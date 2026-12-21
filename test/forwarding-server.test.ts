import { ipcFetch, parseIpcConnection, NAMED_PIPE_PREFIX, isArwNamedPipe, type IpcConnection } from '../src/arw-cli/ipc-client';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm, stat, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { ForwardingServer } from '../src/arw-cli/forwarding-server';
import { registerActiveWorkspace, workspaceCatalogPath } from '../src/arw-cli/workspace-catalog';

const execute = promisify(execFile);
test('CLI endpoint authenticates, enforces workspace identity and handles CLI read/write/exec', async t => {
  const files = new Map([['file', 'before']]);
  let started!:()=>void;
  const running=new Promise<void>(resolve=>{started=resolve});
  let commandSignal: AbortSignal | undefined;
  const hash = (content: string) => `sftp-sha256:${createHash('sha256').update(content).digest('hex')}`;
  const server = new ForwardingServer({
    workspace: { id: 'one', root: '/project', host: 'fixture' },
    async list() { return { entries: [...files.keys()] }; },
    async read(path) {
      const content = files.get(path);
      return { content, hash: content === undefined ? undefined : hash(content) };
    },
    async write(path, content, _signal, expectedHash) {
      if (expectedHash !== undefined) assert.equal(expectedHash, hash(files.get(path)!));
      files.set(path, content);
      return { written: true };
    },
    async run(command, signal) {
      commandSignal = signal;
      if (command === 'sleep 30') {
        started();
        await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));
      }
      const stdout = command.includes('realpath')
        ? `/project\n${command.includes('/project/file') ? '/project/file' : '/project'}\n`
        : command.startsWith('if test -f') ? String(Buffer.byteLength(files.get('file') ?? '')) : command;
      return { stdout, stderr: '', exitCode: command === 'fail' ? 7 : 0 };
    }
  });
  const directory = await mkdtemp(join(tmpdir(), 'arw-cli-test-'));
  const previousConfig=process.env.TABBY_CONFIG_DIRECTORY;
  process.env.TABBY_CONFIG_DIRECTORY=directory;
  let unregister: (()=>Promise<void>)|undefined;
  t.after(async () => {
    await unregister?.();
    if(previousConfig===undefined)delete process.env.TABBY_CONFIG_DIRECTORY;else process.env.TABBY_CONFIG_DIRECTORY=previousConfig;
    await server.stop(); await rm(directory, { recursive: true, force: true });
  });
  await server.start();
  const connection = server.connection;
  assert.equal(typeof (server as any).server.address(),'string','forwarding must bind an IPC path, not a TCP address');
  if(process.platform!=='win32'){
    assert.ok((await stat(connection.socketPath)).isSocket());
    assert.equal((await stat(connection.socketPath)).mode&0o777,0o600);
    assert.equal((await stat(dirname(connection.socketPath))).mode&0o777,0o700);
  }
  const config = join(directory, 'connection.json');
  await writeFile(config, JSON.stringify(connection), { mode: 0o600 });
  unregister=await registerActiveWorkspace(workspaceCatalogPath(),{workspaceId:'one',workspaceRoot:'/project',name:'project',host:'fixture',status:'forwarded',configPath:config});
  const cli = (...args: string[]) => execute(process.execPath,
    [resolve(__dirname, '../dist/arw.cjs'), ...args], {env: {...process.env, TABBY_CONFIG_DIRECTORY: directory}});
  assert.equal((await ipcFetch({...connection,token:'0'.repeat(64)}, { method: 'POST' })).status, 401);
  assert.equal((await ipcFetch(connection, { method: 'POST', headers: { Origin: 'https://example.test' } })).status, 403);
  assert.equal((await ipcFetch(connection,{headers:{Host:'other.local'}})).status,403);
  assert.equal((await ipcFetch(connection,{method:'GET'})).status,405);
  assert.equal((await ipcFetch(connection,{body:'invalid json'})).status,400);
  const workspaces = JSON.parse((await cli('workspaces')).stdout);
  assert.equal(workspaces.workspaces[0].workspaceId, 'one');
  await cli('write', 'file', 'after', '--id', 'one');
  assert.equal(files.get('file'), 'after');
  await cli('write','file',' + append','--append','--id','one');
  assert.equal(files.get('file'),'after + append');
  await cli('write','file','after','--overwrite','--id','one');
  assert.equal(JSON.parse((await cli('read', 'file', '--id', 'one')).stdout).content, 'after');
  const listed = JSON.parse((await cli('list','--id','one','--json','[{"path":".","limit":1},{"path":"src"}]')).stdout);
  assert.deepEqual(listed.results.map(({path,status}: any) => [path,status]),[['.','ok'],['src','ok']]);
  assert.equal(listed.returnedEntries,2);
  const readRequests = join(directory,'reads.json');
  await writeFile(readRequests,JSON.stringify([{path:'file',head:1},{path:'missing'}]));
  await assert.rejects(cli('read','--id','one','--json-file',readRequests),(error: any) => {
    assert.equal(error.code,1);
    const response = JSON.parse(error.stdout);
    assert.deepEqual(response.results.map(({path,status}: any) => [path,status]),[['file','ok'],['missing','error']]);
    assert.equal(response.contentBytes,5);
    return true;
  });
  await assert.rejects(cli('read','--id','one','--json','[{"path":"file","length":3}]'), /integer/);
  await assert.rejects(cli('read', 'file', '--id', 'other'), /Workspace is unavailable/);
  assert.equal((await cli('exec', '--id', 'one', '--raw', '--', 'pwd')).stdout, 'pwd');
  await assert.rejects(cli('exec', '--id', 'one', '--', 'fail'), (error: any) => error.code === 7);
  const {agentActivity}=await import('../src/arw-cli/agent-activity');
  const interrupted=assert.rejects(cli('exec','--id','one','--raw','--','sleep 30'),(error:any)=>{
    assert.equal(error.code,130);
    assert.equal(JSON.parse(error.stderr).code,'ARW_ABORTED');
    return true;
  });
  await running;
  agentActivity.snapshot().find(event=>event.command==='sleep 30')!.abort!();
  await interrupted;
  const proxied=await execute(process.execPath,[resolve(__dirname,'../dist/arw.cjs'),'read','file','--id','one'],{
    env:{...process.env,TABBY_CONFIG_DIRECTORY:directory,NODE_USE_ENV_PROXY:'1',HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',ALL_PROXY:'http://127.0.0.1:1',NO_PROXY:''},
  });
  assert.equal(JSON.parse(proxied.stdout).content,'after','IPC must work with an unreachable HTTP proxy');
  const content = '\n'.repeat(5 * 1024 * 1024);
  const write = (content: string) => ipcFetch(connection, {body: JSON.stringify({name:'remote_write',
    arguments:{workspaceId:'one',path:'file',content,allowEmpty:true}})});
  const accepted = await write(content);
  assert.equal(accepted.status, 200);
  assert.ok((await accepted.json()).result.written);
  assert.equal(files.get('file')?.length, content.length);
  const oversized = await write(content + '\n');
  assert.match((await oversized.json()).result.message, /5 MiB/);
  assert.equal(files.get('file')?.length, content.length);
  await server.stop();
  if(process.platform!=='win32')await assert.rejects(access(dirname(connection.socketPath)));
  assert.equal(commandSignal?.aborted, true);
  assert.throws(() => server.connection, /not enabled/);
  await assert.rejects(ipcFetch(connection));
});


test('IPC validates connection files and Windows pipe names without accepting TCP fallback',()=>{
  const pipe=NAMED_PIPE_PREFIX+'12345678-1234-1234-1234-123456789abc';
  assert.equal(pipe,String.raw`\\.\pipe\arw-12345678-1234-1234-1234-123456789abc`);
  assert.equal(isArwNamedPipe(pipe),true);
  for(const path of ['\\server\\pipe\\arw-test',pipe+'/other',pipe+'\\other','/tmp/arw.sock'])assert.equal(isArwNamedPipe(path),false);
  for(const value of [null,{version:1,url:'http://127.0.0.1:1234/cli?token=secret'},
    {version:2,socketPath:'http://127.0.0.1:1234',token:'a'.repeat(64)},
    {version:2,socketPath:'/tmp/cli.sock',token:'short'}])assert.throws(()=>parseIpcConnection(value),/outdated CLI connection/);
})

test('IPC start and stop serialize concurrent lifecycle calls and discard old connections',async context=>{
  const directory=await mkdtemp(join(tmpdir(),'arw-ipc-lifecycle-'));
  const server=new ForwardingServer({workspace:{id:'lifecycle',root:'/project',host:'fixture'},
    list:async()=>({}),read:async()=>({}),write:async()=>({}),run:async()=>({})},join(directory,'audit.jsonl'));
  context.after(async()=>{await server.stop();await rm(directory,{recursive:true,force:true})});
  const opening=server.start();const closing=server.stop();
  await Promise.all([opening,closing]);assert.throws(()=>server.connection,/not enabled/);
  await Promise.all([server.start(),server.start()]);
  const previous=server.connection;
  await Promise.all([server.stop(),server.stop()]);
  if(process.platform!=='win32')await assert.rejects(access(dirname(previous.socketPath)));
  await server.start();assert.notEqual(server.connection.socketPath,previous.socketPath);
  assert.notEqual(server.connection.token,previous.token);
  await assert.rejects(ipcFetch(previous));
  const controller=new AbortController();controller.abort();
  await assert.rejects(ipcFetch(server.connection,{signal:controller.signal}),{name:'AbortError'});
  const response=await ipcFetch(server.connection,{body:JSON.stringify({name:'list_remote_workspaces',arguments:{}})});
  assert.equal(response.status,200);
})

test('truncated command output remains readable after forwarding reconnects',async context=>{
  const directory=await mkdtemp(join(tmpdir(),'arw-output-reconnect-'))
  const output='x'.repeat(70000),workspace={id:'output-reconnect',root:'/project',host:'fixture'}
  const makeServer=()=>new ForwardingServer({workspace,list:async()=>({}),read:async()=>({}),write:async()=>({}),
    run:async()=>({stdout:output,stderr:'',exitCode:0})},join(directory,'audit.jsonl'))
  const request=(connection:IpcConnection,name:string,arguments_:Record<string,unknown>)=>ipcFetch(connection,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name,arguments:{...arguments_,workspaceId:workspace.id}})})
  const first=makeServer();context.after(async()=>{await first.stop();await rm(directory,{recursive:true,force:true})})
  await first.start()
  const started=await(await request(first.connection,'run_remote_command',{command:'pwd'})).json() as any
  const outputId=started.result.outputId
  assert.ok(outputId)
  await first.stop()
  const replacement=makeServer();context.after(()=>replacement.stop())
  await replacement.start()
  const continued=await(await request(replacement.connection,'remote_output',{outputId,stream:'stdout',offset:32768,length:1000})).json() as any
  assert.equal(continued.result.content,'x'.repeat(1000))
  assert.equal(continued.result.offset,32768)
})


test('Unix IPC remains usable when the configured temporary path exceeds socket limits',{skip:process.platform==='win32'},async()=>{
  const directory=await mkdtemp(join(tmpdir(),'arw-long-temp-')),previous=process.env.TMPDIR;
  const server=new ForwardingServer({workspace:{id:'long-temp',root:'/project',host:'fixture'},
    list:async()=>({}),read:async()=>({}),write:async()=>({}),run:async()=>({})},join(directory,'audit.jsonl'));
  try{
    process.env.TMPDIR=join(directory,'nested'.repeat(30));
    await server.start();
    const result=await ipcFetch(server.connection,{body:JSON.stringify({name:'list_remote_workspaces',arguments:{}})});
    assert.equal((await result.json()).result.workspaces[0].workspaceId,'long-temp');
    assert.ok(Buffer.byteLength(server.connection.socketPath)<=100);
  }finally{
    if(previous===undefined)delete process.env.TMPDIR;else process.env.TMPDIR=previous;
    await server.stop();await rm(directory,{recursive:true,force:true});
  }
})


test('a paused forwarding endpoint rejects new commands before backend execution',async context=>{
  let commands=0;
  const server=new ForwardingServer({workspace:{id:'retry',root:'/project',host:'fixture'},
    list:async()=>({entries:[]}),read:async()=>({content:''}),write:async()=>({}),
    run:async()=>{commands++;return {stdout:'',stderr:'',exitCode:0};}});
  context.after(()=>server.stop());
  await server.start();
  assert.equal(server.pauseWhenIdle(),true);
  const response=await ipcFetch(server.connection,{body:JSON.stringify({name:'run_remote_command',arguments:{workspaceId:'retry',command:'ls'}})});
  const result:any=(await response.json()).result;
  assert.equal(result.status,'error');assert.match(result.message,/转发正在重建/);
  assert.equal(commands,0);
});

test('command output budget evicts the oldest entry across workspaces',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'arw-output-budget-'))
  const servers:ForwardingServer[]=[]
  t.after(async()=>{await Promise.all(servers.map(server=>server.stop()));await rm(directory,{recursive:true,force:true})})
  const invoke=async(index:number,name:string,args:Record<string,unknown>)=>{
    const body=JSON.stringify({name,arguments:{workspaceId:'budget-'+index,...args}})
    const response=await ipcFetch(servers[index].connection,{body})
    return (await response.json() as any).result
  }
  const ids:string[]=[]
  for(let i=0;i<4;i++){
    const server=new ForwardingServer({workspace:{id:'budget-'+i,root:'/p',host:'fixture'},
      list:async()=>({}),read:async()=>({}),write:async()=>({}),
      run:async()=>({stdout:'x'.repeat(7*1024*1024),stderr:'',exitCode:0})},join(directory,'audit.jsonl'))
    servers.push(server)
    await server.start()
    ids.push((await invoke(i,'run_remote_command',{command:'pwd'})).outputId)
  }
  const read=(index:number,outputId:string)=>invoke(index,'remote_output',{outputId,stream:'stdout',length:4})
  assert.equal((await read(0,ids[0])).status,'error')
  assert.equal((await read(1,ids[1])).content,'xxxx')
  assert.equal((await read(1,ids[2])).status,'error')
})

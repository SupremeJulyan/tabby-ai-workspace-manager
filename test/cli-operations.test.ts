import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile, readFile, symlink, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ForwardingServer } from '../src/arw-cli/forwarding-server';
import { fileOperation, selectText } from '../src/arw-cli/operations';
import { sftpCopy } from '../src/adapters/sftp-copy';
import { RemotePathGuard } from '../src/security/remote-path';
import { sftpFixture } from './sftp-copy-fixture';
import { localWorkspace } from '../src/arw-tree/workspace';
import { registerActiveWorkspace, workspaceCatalogPath } from '../src/arw-cli/workspace-catalog';
const execute = promisify(execFile);
import { writeWorkspaceBinding } from '../src/arw-cli/workspace-binding';

test('search scans files beyond the text read limit', async () => {
  const content = 'x\n'.repeat(3 * 1024 * 1024) + 'arw-marker';
  const backend = {
    workspace: {id:'search', root:'/project', host:'fixture'},
    list: async () => ({entries:[{path:'large.txt', name:'large.txt'}]}),
    read: async () => ({content}),
    fileSize: async () => Buffer.byteLength(content),
    write: async () => ({}),
    run: async () => ({}),
  };
  const signal = new AbortController().signal;
  await assert.rejects(fileOperation(backend, 'remote_read', {path:'large.txt'}, signal), /5 MiB/);
  const result = await fileOperation(backend, 'remote_search', {query:'arw-marker',mode:'files'}, signal);
  assert.deepEqual(result, {results:[{path:'large.txt'}], truncated:false, complete:true, skippedFiles:0, timedOut:false});
});

test('text search handles newline-separated patterns and returns overlapping context only once', async () => {
  const backend = {
    workspace:{id:'search',root:'/project',host:'fixture'},
    list:async()=>({entries:[{path:'file',name:'file'}]}),
    read:async()=>({content:'before\nALPHA\nbetween\nbeta\nafter\n'}),
    write:async()=>({}),run:async()=>({}),
  };
  const signal = new AbortController().signal;
  const result = await fileOperation(backend,'remote_search',{query:'alpha\nbeta',fixedStrings:true,ignoreCase:true,contextLines:1},signal) as {results:unknown[]};
  assert.deepEqual(result.results,[
    {path:'file',line:1,text:'before',context:true},{path:'file',line:2,text:'ALPHA'},
    {path:'file',line:3,text:'between',context:true},{path:'file',line:4,text:'beta'},
    {path:'file',line:5,text:'after',context:true},
  ]);
});

test('CLI uses its exact directory binding, not inherited environment or parent bindings',async t=>{
  const root=await mkdtemp(join(tmpdir(),'arw-bound-cli-'));
  const servers:ForwardingServer[]=[],unregister:Array<()=>Promise<void>>=[];
  let terminalMode=false;
  t.after(async()=>{for(const remove of unregister)await remove();await Promise.all(servers.map(server=>server.stop()));await rm(root,{recursive:true,force:true,maxRetries:5})});
  for(const id of ['one','two']){
    const server=new ForwardingServer({workspace:{id,root:`/projects/${id}`,host:'fixture'},terminalOnly:()=>terminalMode,
      list:async()=>({entries:[]}),read:async()=>({content:id,hash:id}),write:async(_path,content)=>({content,hash:id}),
      run:async command=>({stdout:command.includes('realpath') ? `/projects/${id}\n${command.includes('/file')?`/projects/${id}/file`:`/projects/${id}`}\n` : command.startsWith('if test -f')?'0':id,stderr:'',exitCode:0})});
    servers.push(server);await server.start();
    const config=join(root,`${id}.json`);await writeFile(config,JSON.stringify(server.connection));
    unregister.push(await registerActiveWorkspace(join(root,'omw','workspaces.json'),{workspaceId:id,workspaceRoot:`/projects/${id}`,name:id,host:'fixture',port:2222,user:'alice',status:'forwarded',configPath:config}));
  }
  const binding={version:2 as const,kind:'remote' as const,workspaceId:'one',remoteRoot:'/projects/one',host:'fixture',port:2222,user:'alice',terminalOnly:false,catalogPath:join(root,'omw','workspaces.json')};
  writeWorkspaceBinding(root,binding);
  const env={...process.env,TABBY_CONFIG_DIRECTORY:root,ARW_WORKSPACE_ID:'two',ARW_WORKSPACE_ROOT:'/wrong/local/project',ARW_WORKSPACE_KIND:'local'};
  const cli=(args:string[],overrides:Record<string,string>={})=>execute(process.execPath,[resolve('dist/arw.cjs'),...args],{cwd:root,env:{...env,...overrides}});
  assert.equal(JSON.parse((await cli(['read','file'])).stdout).content,'one');
  assert.equal(JSON.parse((await cli(['write','file','updated'])).stdout).content,'updated');
  assert.equal((await cli(['exec','--raw','pwd'])).stdout,'one');
  terminalMode=true;
  assert.equal((await cli(['exec','--raw','pwd'])).stdout,'one');
  await assert.rejects(cli(['read','file']),/Terminal mode uses arw exec/);
  terminalMode=false;
  assert.equal(JSON.parse((await cli(['workspaces'])).stdout).workspaces.length,2);
  assert.equal(JSON.parse((await cli(['read','file','--id','two'])).stdout).content,'two');
  assert.equal(JSON.parse((await cli(['read','file','--id','two'])).stdout).content,'two');
  assert.equal(JSON.parse((await cli(['write','file','authorized change','--id','two'])).stdout).content,'authorized change');
  assert.equal(JSON.parse((await cli(['read','file'])).stdout).content,'one');
  assert.deepEqual(JSON.parse(await readFile(join(root,'.awm','workspace.json'),'utf8')),binding);
  for(const change of [{host:'other'},{port:22},{user:'bob'},{remoteRoot:'/projects/two'}]){
    await writeFile(join(root,'.awm','workspace.json'),JSON.stringify({...binding,...change}));
    await assert.rejects(cli(['read','file']),/identity has changed/);
  }
  await writeFile(join(root,'.awm','workspace.json'),JSON.stringify(binding));
  const child=join(root,'child');await mkdir(child);
  await assert.rejects(execute(process.execPath,[resolve('dist/arw.cjs'),'read','file'],{cwd:child,env}),/--id is required/);
  await writeFile(join(root,'.awm','workspace.json'),'invalid');
  await assert.rejects(cli(['read','file']),/JSON|Unexpected/);
  await writeFile(join(root,'.awm','workspace.json'),JSON.stringify({...binding,catalogPath:'relative'}));
  await assert.rejects(cli(['read','file']),/Invalid .*binding/);
  await writeFile(join(root,'.awm','workspace.json'),JSON.stringify(binding));
  await unregister[0]();
  await assert.rejects(cli(['read','file']),/Bound workspace is unavailable/);
  assert.equal(JSON.parse((await cli(['read','file','--id','two'])).stdout).content,'two');
  const replacement=new ForwardingServer({workspace:{id:'one',root:'/projects/one',host:'fixture'},
    list:async()=>({entries:[]}),read:async()=>({content:'reconnected',hash:'new'}),write:async()=>({}),run:async()=>({stdout:'',stderr:'',exitCode:0})});
  servers.push(replacement);await replacement.start();
  const replacementConfig=join(root,'replacement.json');await writeFile(replacementConfig,JSON.stringify(replacement.connection));
  unregister.push(await registerActiveWorkspace(join(root,'omw','workspaces.json'),{workspaceId:'one',workspaceRoot:'/projects/one',name:'one',host:'fixture',port:2222,user:'alice',status:'forwarded',configPath:replacementConfig}));
  assert.equal(JSON.parse((await cli(['read','file'])).stdout).content,'reconnected');
});

test('CLI performs structured reads and listings, searches, edits, and file management', {
  // This integration fixture exercises the POSIX remote-path guard and shell commands.
  // Windows runs the portable CLI suite; Linux CI runs this full POSIX integration case.
  skip: process.platform === 'win32' ? 'POSIX remote workspace fixture is not compatible with Windows paths/shell' : false,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'arw-operations-'));
  const workspace = localWorkspace(root);
  const progress:Array<{direction:string;name:string;size?:number;bytes:number;success?:boolean}>=[];
  let cancel=false;
  const server = new ForwardingServer({workspace: {id: 'fixture', root, host: 'localhost'},
    copy: sftpCopy(async () => sftpFixture(), new RemotePathGuard(root, (command, signal) => workspace.run(command, signal)),
      (direction,name,size)=>{
        const item={direction,name,size,bytes:0,success:undefined as boolean|undefined};
        progress.push(item);
        return {advance:n=>{item.bytes+=n},finish:success=>{item.success=success},isCancelled:()=>cancel};
      }),
    list: async path => ({entries: await workspace.list(path)}),
    read: path => workspace.read(path),
    write: (path, content, _signal, hash) => workspace.write(path, content, hash),
    run: (command, signal, options) => command === 'printf %s "$HOME"'
      ? Promise.resolve({stdout:root,stderr:'',exitCode:0}) : workspace.run(command, signal, options),
  }, join(root, 'audit.jsonl'));
  await server.start();
  const config = join(root, 'connection.json');
  await writeFile(config, JSON.stringify(server.connection));
  const previousConfig=process.env.TABBY_CONFIG_DIRECTORY;
  process.env.TABBY_CONFIG_DIRECTORY=root;
  const unregister=await registerActiveWorkspace(workspaceCatalogPath(),{workspaceId:'fixture',workspaceRoot:root,name:'fixture',host:'localhost',status:'forwarded',configPath:config});
  t.after(async () => {
    await unregister();
    if(previousConfig===undefined)delete process.env.TABBY_CONFIG_DIRECTORY;else process.env.TABBY_CONFIG_DIRECTORY=previousConfig;
    await server.stop(); await rm(root, {recursive: true, force: true});
  });
  const cli = async (...args: string[]) => JSON.parse((await execute(process.execPath, [resolve('dist/arw.cjs'), '--id', 'fixture', ...args], {env: {...process.env, TABBY_CONFIG_DIRECTORY: root}})).stdout);
  for (const verb of ['git-pull', 'git-push', 'git', 'cp', 'batch', 'list-many', 'read-many', 'search', 'find']) {
    await assert.rejects(cli(verb), /Unsupported command/, verb);
  }
  await writeFile(join(root, 'a.txt'), 'one\n你好\nthree\n');
  const original = await cli('read', 'a.txt');
  await assert.rejects(cli('write', 'a.txt', '', '--allow-unconditional'), /Unknown option/);
  await assert.rejects(cli('write', 'a.txt', ' \n\t'), /allow-empty/);
  await assert.rejects(cli('write', 'a.txt', ''), /allow-empty/);
  await assert.rejects(cli('write', 'a.txt', 'x', '--allow-empty', '--allow-empty'), /Duplicate option/);
  await assert.rejects(cli('write', 'a.txt', 'x', '--file', 'unused'), /Unsupported option for write: --file/);
  await assert.rejects(cli('write', 'a.txt', 'replacement', '--expected-hash', 'wrong'), /Unknown option/);
  assert.equal((await cli('read', 'a.txt')).content, original.content, 'misused arguments never reach the writer');
  await cli('write', 'a.txt', 'replacement');
  assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'replacement');
  await cli('write', 'a.txt', original.content);
  await cli('write', 'intentional-empty', '', '--allow-empty');
  assert.equal(await readFile(join(root, 'intentional-empty'), 'utf8'), '');
  await rm(join(root, 'intentional-empty'));

  assert.equal((await cli('read', 'a.txt', '--head', '2')).content, 'one\n你好\n');
  assert.equal((await cli('read', 'a.txt', '--tail', '1')).content, 'three\n');
  assert.equal((await cli('read', 'a.txt', '--start-line', '2', '--line-count', '1')).content, '你好\n');
  assert.equal((await cli('read', 'a.txt', '--offset', '4', '--length', '6')).content, '你好');
  await assert.rejects(cli('read', 'a.txt', '--head', '1', '--tail', '1'), /Choose/);
  const page = await cli('list', '--limit', '1');
  assert.equal(page.entries.length, 1); assert.equal(page.nextCursor, '1');
  assert.equal((await cli('list', '--limit', '1', '--cursor', '1')).entries.length, 1);
  assert.deepEqual((await cli('find-name', '*.txt')).results, [{path: 'a.txt'}]);
  assert.deepEqual((await cli('find-text', '你好', '--mode', 'files', '--json', '{"include":"*.txt"}')).results, [{path: 'a.txt'}]);
  const reads = await cli('read', '--json', '[{"path":"a.txt","head":1},{"path":"a.txt","tail":1}]');
  assert.deepEqual(reads.results.map(({content}: {content: string}) => content), ['one\n', 'three\n']);
  await assert.rejects(cli('read', '--json', '{"requests":[{"path":"a.txt"}]}'), /JSON must be an array/);
  await assert.rejects(cli('read', '--json', '[{"path":"a.txt","head":1},{"path":"missing"},{"path":"a.txt","tail":1}]'),
    (error: {code: number; stdout: string}) => {
      assert.equal(error.code, 1);
      const {results} = JSON.parse(error.stdout);
      assert.deepEqual(results.map(({path, status}: {path: string; status: string}) => [path, status]),
        [['a.txt', 'ok'], ['missing', 'error'], ['a.txt', 'ok']]);
      assert.equal(results[2].content, 'three\n');
      return true;
    });

  await cli('create', 'folder-upload', 'directory');
  const listings = await cli('list', '--json', '[{"path":"folder-upload"},{"path":".","limit":1}]');
  assert.deepEqual(listings.results[0].entries, []);
  assert.equal(listings.results[1].nextCursor, '1');
  const downloadDir = join(root, 'downloads');
  await mkdir(downloadDir);
  const binary = Buffer.alloc(2 * 1024 * 1024 + 11, 0x81); binary[0] = 0;
  const source = join(root, 'source.bin');
  await writeFile(source, binary);
  await cli('upload', source, '~/folder-upload');
  await cli('download', '~/folder-upload/source.bin', downloadDir);
  assert.deepEqual(await readFile(join(downloadDir, 'source.bin')), binary);
  await cli('download', '~/folder-upload', downloadDir);
  assert.deepEqual(await readFile(join(downloadDir, 'folder-upload', 'source.bin')), binary);
  await assert.rejects(cli('download', 'folder-upload/source.bin', downloadDir), /already exists/);
  await assert.rejects(cli('upload', source, 'folder-upload'), /already exists/);
  assert.deepEqual(progress,['write','read','read'].map(direction=>({
    direction,name:'source.bin',size:binary.length,bytes:binary.length,success:true,
  })));
  cancel=true;
  try {
    const cancelled=join(root,'cancelled');
    await mkdir(cancelled);
    for(const args of [['upload',source,cancelled],['download','folder-upload/source.bin',cancelled]]){
      await assert.rejects(cli(...args),(error:any)=>error.code===130&&JSON.parse(error.stderr).code==='ARW_ABORTED');
      assert.equal(progress.at(-1)?.success,false);
      assert.deepEqual(await (await import('node:fs/promises')).readdir(cancelled),[]);
    }
  } finally {cancel=false}
  await assert.rejects(cli('upload', source, 'folder-upload/source.bin'), /destination must be an existing directory/);
  await assert.rejects(cli('download', 'folder-upload', join(root, 'missing-directory')), /destination must be an existing directory/);
  const command = await execute(process.execPath, [resolve('dist/arw.cjs'), '--id', 'fixture', 'exec', '--raw', "printf '%070000d' 1"], {env: {...process.env, TABBY_CONFIG_DIRECTORY: root}});
  assert.equal(command.stdout.length, 32768);
  const metadata = JSON.parse(command.stderr);
  const continued = await cli('output', metadata.outputId, 'stdout', '--offset', String(metadata.nextOffsets.stdout));
  assert.equal(continued.content.length, 70000 - 32768);
  assert.equal(continued.truncated, false);
  const large = await execute(process.execPath, [resolve('dist/arw.cjs'), '--id', 'fixture', 'exec', '--raw', "printf '%01200000d' 1"], {env: {...process.env, TABBY_CONFIG_DIRECTORY: root}});
  const largeMetadata = JSON.parse(large.stderr);
  const end = await cli('output', largeMetadata.outputId, 'stdout', '--offset', '1199990');
  assert.equal(end.content, '0000000001');
  assert.equal((await cli('read', 'a.txt', '--compact')).truncated, undefined);
  assert.equal((await cli('exec', 'printf test', '--verbose')).stdout, 'test');
  await assert.rejects(cli('exec', '--command', 'printf test'), /Unknown option.*--command/);
  const version = await execute(process.execPath, [resolve('dist/arw.cjs'), '--version']);
  assert.match(version.stdout, /^arw \d+\.\d+\.\d+/);
  await assert.rejects(cli('output', 'missing', 'stdout'), /expired/);
  await cli('edit', 'a.txt', '--json', '{"edits":[{"oldText":"one","newText":"first"}]}');
  assert.match(await readFile(join(root, 'a.txt'), 'utf8'), /^first/);
  await assert.rejects(cli('edit', 'a.txt', '--json', '{"expectedHash":"stale","edits":[{"oldText":"first","newText":"bad"}]}'), /Unsupported input field/);
  const {agentActivity}=await import('../src/arw-cli/agent-activity')
  const activity=agentActivity.snapshot().find(event=>event.root===root&&event.operation==='remote_edit')!
  assert.match(await activity.loadDiff!(),/^\+first/m)
  await writeFile(join(root,'a.txt'),'external change')
  await assert.rejects(activity.restore!(),/还原|restore/i)
  assert.equal(await readFile(join(root,'a.txt'),'utf8'),'external change')
  await writeFile(join(root,'a.txt'),'first\n你好\nthree\n')
  await activity.restore!()
  assert.equal(await readFile(join(root,'a.txt'),'utf8'),'one\n你好\nthree\n')
  await writeFile(join(root,'a.txt'),'first\n你好\nthree\n')
  await cli('create', 'folder', 'directory');
  await cli('create', 'folder/new', 'file', '--content', 'payload');
  await assert.rejects(cli('create', 'folder/new', 'file'), /failed|exists/i);
  await cli('chmod', 'folder/new', '640');
  assert.equal((await stat(join(root, 'folder/new'))).mode & 0o777, 0o640);
  await cli('move', 'folder/new', 'folder/moved');
  assert.equal(await readFile(join(root, 'folder/moved'), 'utf8'), 'payload');
  await assert.rejects(cli('delete', 'folder'), /failed|empty/i);
  await cli('delete', 'folder', '-r');
  await assert.rejects(stat(join(root, 'folder')), {code: 'ENOENT'});
  await assert.rejects(cli('delete', '.', '-r'), /workspaceRoot/);
  await symlink(join(root, 'a.txt'), join(root, 'linked'));
  await assert.rejects(cli('delete', 'linked'), /symbolic/);
  assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'first\n你好\nthree\n');
  await symlink(tmpdir(), join(root, 'escape'));
  await assert.rejects(cli('create', 'escape/forbidden', 'file'), /escapes/);
  await assert.rejects(cli('upload', source, 'escape'), /escapes/);
  await assert.rejects(cli('read', 'a.txt', '--config', join(root,'missing-config.json')), /ENOENT/);
  const rawCli = (...args: string[]) => execute(process.execPath, [resolve('dist/arw.cjs'), ...args], {env: {...process.env, TABBY_CONFIG_DIRECTORY: root}});
  await assert.rejects(rawCli('read', 'a.txt'), /--id is required/);
  await assert.rejects(rawCli('read', 'a.txt', '--workspace', 'missing'), /Unknown option.*--workspace/);
  await assert.rejects(rawCli('read', 'a.txt', '--id', 'missing'), /Workspace is unavailable/);
  await assert.rejects(cli('read', 'a.txt', '--id', 'missing'), /Duplicate option: --id/);
  await assert.rejects(cli('workspaces'), /does not accept --id/);
  await assert.rejects(cli('install'), /Unsupported/);
  await assert.rejects(cli('upload'), /local path must be a string/);
  await assert.rejects(cli('read', 'a.txt', '--input', '{"workspaceId":"other"}'), /Unknown option.*--input/);
  await assert.rejects(cli('read', '--json', '[{"path":"a.txt","workspaceId":"other"}]'), /Unsupported request field/);
});

test('UTF-8 continuation always advances and does not split a character', () => {
  const selected = selectText('你好', {offset: 0, length: 1});
  assert.equal(selected.content, '你');
  assert.equal(selected.nextOffset, 3);
  assert.equal(selectText('你好', {offset: selected.nextOffset, length: 1}).content, '好');
  assert.throws(() => selectText('text', {head: -1}), /integer/);
  assert.throws(() => selectText('text', {offset: 0, tail: 2}), /Choose/);
});

test('shared target binding preserves session choice and survives session cleanup',async t=>{
  const root=await mkdtemp(join(tmpdir(),'arw-shared-target-'));
  const servers:ForwardingServer[]=[],removes:Array<()=>Promise<void>>=[];
  t.after(async()=>{for(const remove of removes)await remove();await Promise.all(servers.map(server=>server.stop()));await rm(root,{recursive:true,force:true,maxRetries:5})});
  const catalogPath=join(root,'omw','workspaces.json');
  const binding={version:2 as const,kind:'remote' as const,workspaceId:'one',remoteRoot:'/project',host:'fixture',port:22,user:'alice',terminalOnly:false,catalogPath};
  for(const id of ['one','two','wrong-user','terminal:other']){
    const server=new ForwardingServer({workspace:{id,root:'/project',host:'fixture'},list:async()=>({entries:[]}),read:async()=>({content:id,hash:id}),write:async()=>({}),run:async()=>({stdout:id,stderr:'',exitCode:0})});
    servers.push(server);await server.start();
    const config=join(root,id.replace(':','-')+'.json');await writeFile(config,JSON.stringify(server.connection));
    removes.push(await registerActiveWorkspace(catalogPath,{workspaceId:id,workspaceRoot:id==='two'?'/project/':'/project',host:'fixture',port:22,user:id==='wrong-user'?'bob':'alice',name:id,status:'forwarded',configPath:config}));
  }
  writeWorkspaceBinding(root,binding);
  writeWorkspaceBinding(root,{...binding,workspaceId:'two'},true);
  assert.equal(JSON.parse(await readFile(join(root,'.awm','workspace.json'),'utf8')).workspaceId,'one');
  const cli=async(session:string)=>JSON.parse((await execute(process.execPath,[resolve('dist/arw.cjs'),'read','file'],{cwd:root,env:{...process.env,ARW_SESSION_WORKSPACE_ID:session}})).stdout).content;
  assert.equal(await cli('one'),'one');
  assert.equal(await cli('two'),'two');
  assert.equal(await cli('wrong-user'),'one');
  assert.equal(await cli('terminal:other'),'one');
  await removes[1]();await servers[1].stop();
  assert.equal(await cli('one'),'one');
  assert.equal(await cli('two'),'one');
  await removes[0]();await servers[0].stop();
  await assert.rejects(cli('one'),/Bound workspace is unavailable/);
});

test('line windows preserve CRLF, blank lines and unterminated Unicode text',()=>{
  for(const content of ['','\n','\n\n','A\r\n\n末尾','a\nb\nc\nd\n','one\n\nthree\n\nend']){
    const lines=content.match(/[^\n]*\n|[^\n]+$/g)??[]
    for(let i=0;i<8;i++){
      assert.equal(selectText(content,{tail:i}).content,lines.slice(Math.max(0,lines.length-i)).join(''))
      assert.equal(selectText(content,{startLine:i+1,lineCount:2}).content,lines.slice(i,i+2).join(''))
    }
  }
})

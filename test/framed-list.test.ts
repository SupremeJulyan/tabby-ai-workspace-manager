import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);

test('list --config uses framed IPC, recovers only a unique active ID and never rewrites explicit bindings', async t => {
  const root = await mkdtemp(join(tmpdir(), 'arw-frame-'));
  const cwd = join(root, 'nested');
  await mkdir(join(cwd, '.awm'), {recursive:true});
  const marker = join(cwd, '.awm', 'workspace.json');
  const original = JSON.stringify({version:2, kind:'remote', workspaceId:'expired', extra:'preserved'});
  await writeFile(marker, original);
  const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\arw-test-${randomUUID()}` : join(root, 'app.sock');
  const config = join(root, 'connection.json');
  await writeFile(config, JSON.stringify({version:2,socketPath,token:'test-token',timeoutMs:2000}));
  let workspaces = [{workspaceId:'active', localRoot:root}];
  const calls: string[] = [];
  let listingFailure = false;
  const server = createServer(socket => {
    let buffer = Buffer.alloc(0);
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer,chunk]);
      if (buffer.length < 4 || buffer.length < 4 + buffer.readUInt32BE()) return;
      const {id, token, action, payload} = JSON.parse(buffer.subarray(4).toString());
      assert.equal(token,'test-token');
      assert.equal(action,'cli');
      calls.push(payload.name);
      const result = payload.name === 'list_remote_workspaces' ? {workspaces} :
        payload.name === 'remote_read' ? {content:payload.arguments.path, workspaceId:payload.arguments.workspaceId} :
        payload.name === 'remote_upload' ? payload.arguments :
        payload.name === 'run_remote_command' ? {stdout:'out',stderr:'err',exitCode:7} :
        listingFailure ? {status:'error',code:'DENIED'} :
        payload.arguments.requests ? {results:payload.arguments.requests.map(({path}: {path:string}) => ({path,workspaceId:payload.arguments.workspaceId}))} :
        {entries:[],path:payload.arguments.path ?? '.',limit:payload.arguments.limit,cursor:payload.arguments.cursor,status:'ok',workspaceId:payload.arguments.workspaceId};
      const body=Buffer.from(JSON.stringify({id,ok:true,result:{result}}));
      const header=Buffer.alloc(4); header.writeUInt32BE(body.length);
      socket.write(header.subarray(0,2)); socket.end(Buffer.concat([header.subarray(2),body]));
    });
  });
  t.after(async () => { await new Promise<void>(done => server.close(() => done())); await rm(root,{recursive:true,force:true}); });
  await new Promise<void>((done, reject) => server.once('error',reject).listen(socketPath,done));
  const list = (...args: string[]) => exec(process.execPath,[resolve('dist/arw.cjs'),'list','--config',config,...args],{cwd});
  const run = (...args: string[]) => list('--json','[{"path":"src"}]',...args);
  assert.deepEqual(JSON.parse((await list('src','--id','explicit','--limit','2','--cursor','opaque','--compact')).stdout),
    {entries:[],path:'src',limit:2,cursor:'opaque',workspaceId:'explicit'});
  assert.equal(await readFile(marker,'utf8'),original);
  await assert.rejects(run('src'), /inside the JSON array/);
  await assert.rejects(list('--limit','10001'), /Invalid list request/);
  assert.deepEqual(calls.splice(0),['remote_list']);
  assert.deepEqual(JSON.parse((await run('--id','explicit')).stdout),{results:[{path:'src',workspaceId:'explicit'}]});
  assert.deepEqual(calls,['remote_list']);
  assert.equal(await readFile(marker,'utf8'),original);
  workspaces.push({workspaceId:'other',localRoot:cwd});
  await assert.rejects(run(), /multiple active placeholder matches/);
  assert.equal(await readFile(marker,'utf8'),original);
  workspaces = [];
  await assert.rejects(run(), /no active placeholder matches/);
  assert.equal(await readFile(marker,'utf8'),original);
  workspaces = [{workspaceId:'active',localRoot:root}];
  assert.deepEqual(JSON.parse((await run()).stdout),{results:[{path:'src',workspaceId:'active'}]});
  assert.deepEqual(JSON.parse(await readFile(marker,'utf8')),{version:2,kind:'remote',workspaceId:'active',extra:'preserved'});
  assert.deepEqual(calls,['remote_list','list_remote_workspaces','list_remote_workspaces','list_remote_workspaces','remote_list']);
  await writeFile(marker, original);
  assert.deepEqual(JSON.parse((await list()).stdout),{entries:[],path:'.',status:'ok',workspaceId:'active'});
  assert.equal(JSON.parse(await readFile(marker,'utf8')).workspaceId,'active');
  await writeFile(marker, original);
  listingFailure = true;
  for (const request of [run,list]) await assert.rejects(request(), (error: {code?:number;stdout?:string}) => {
    assert.equal(error.code,1);
    assert.deepEqual(JSON.parse(error.stdout!),{status:'error',code:'DENIED'});
    return true;
  });
  assert.equal(await readFile(marker,'utf8'),original);
  const bundled = resolve('dist/arw.cjs');
  const runCli = (script: string, env: NodeJS.ProcessEnv, ...args: string[]) => exec(process.execPath,[script,...args],{cwd,env});
  const cleanEnv = {...process.env}; delete cleanEnv.ARW_CONFIG;
  const invalidEnv = {...cleanEnv,ARW_CONFIG:join(root,'missing.json')};
  const envConfig = {...cleanEnv,ARW_CONFIG:config};
  assert.deepEqual(JSON.parse((await runCli(bundled,invalidEnv,'workspaces','--config',config)).stdout),{workspaces:[{workspaceId:'active'}]});
  assert.deepEqual(JSON.parse((await runCli(bundled,envConfig,'read','README.md','--id','active')).stdout),{content:'README.md',workspaceId:'active'});
  assert.deepEqual(JSON.parse((await runCli(bundled,envConfig,'upload','remote-dir','--id','active')).stdout),{remoteDirectory:'remote-dir',workspaceId:'active'});
  await assert.rejects(runCli(bundled,envConfig,'exec','task','--id','active','--raw'),(error:{code?:number;stdout?:string;stderr?:string})=>
    error.code===7 && error.stdout==='out' && error.stderr==='err');
  const copied = join(root,'arw.cjs');
  await copyFile(bundled,copied);
  await copyFile(config,join(root,'.arw-connection.json'));
  assert.deepEqual(JSON.parse((await runCli(copied,cleanEnv,'read','README.md','--id','active')).stdout),{content:'README.md',workspaceId:'active'});
  await assert.rejects(runCli(copied,invalidEnv,'workspaces'),/ENOENT.*missing\.json/);
  await new Promise<void>(done => server.close(() => done()));
  await writeFile(marker, original);
  await assert.rejects(run(), /ENOENT|ECONNREFUSED/);
  assert.equal(await readFile(marker,'utf8'),original);
});

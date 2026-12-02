import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cliIpcRequest, readCliIpcConnection } from '../src/arw-cli/cli-ipc';

function frame(value: unknown) {
  const body = Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

test('framed IPC rejects malformed replies, redacts authentication errors and bounds incomplete requests', async t => {
  const root = await mkdtemp(join(tmpdir(),'arw-ipc-boundary-'));
  const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\arw-test-${randomUUID()}` : join(root,'ipc.sock');
  const token = 'hidden-test-credential';
  let reply: (id: string) => Buffer | undefined = () => undefined;
  let closed: Promise<void>;
  const server = createServer(socket => {
    closed = new Promise(resolve => socket.once('close', () => resolve()));
    let buffer = Buffer.alloc(0);
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer,chunk]);
      if (buffer.length < 4 || buffer.length < 4 + buffer.readUInt32BE()) return;
      const output = reply(JSON.parse(buffer.subarray(4).toString()).id);
      if (output) socket.end(output);
      else socket.write(Buffer.from([0,0]));
    });
  });
  t.after(async () => { await new Promise<void>(done => server.close(() => done())); await rm(root,{recursive:true,force:true}); });
  await new Promise<void>((done,reject) => server.once('error',reject).listen(socketPath,done));
  const config = {version:2 as const,socketPath,token};
  const run = (timeoutMs = 2000) => cliIpcRequest({...config,timeoutMs},'cli',{});
  reply = () => frame({id:'wrong',ok:true});
  await assert.rejects(run(), /ID mismatch/);
  reply = () => frame({id:'',ok:true});
  await assert.rejects(run(), /ID mismatch/);
  reply = () => frame({id:'',ok:false,error:{message:`Denied ${token}`}});
  await assert.rejects(run(), {message:'Denied <hidden>'});
  reply = () => Buffer.from([4,0,0,1]);
  await assert.rejects(run(), /frame size/);
  reply = () => Buffer.from([0,0,0,1,0x7b]);
  await assert.rejects(run(), /response JSON/);
  reply = () => Buffer.from([0,0,0,8,0x7b]);
  await assert.rejects(run(), /without a complete response/);
  reply = () => undefined;
  await assert.rejects(run(100), /request timed out/);
  await closed!;
  reply = id => frame({id,ok:true,result:'ok'});
  assert.equal(await run(0),'ok');
  const file = join(root,'config.json');
  await writeFile(file,JSON.stringify({...config,timeoutMs:-1}));
  await assert.rejects(readCliIpcConnection(file), /Invalid CLI IPC timeoutMs/);
});

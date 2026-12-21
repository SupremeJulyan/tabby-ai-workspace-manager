import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import test from 'node:test';
import type { ForwardingBackend } from '../src/arw-cli/forwarding-server';
import { fileOperation } from '../src/arw-cli/operations';

const root = '/workspace';
const limit = 5 * 1024 * 1024;
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
// The backend's optimistic version is intentionally distinct from sha256sum output.
const version = (bytes: Buffer) => `backend:${digest(bytes)}`;

function fixture(initial: Record<string, string | Buffer> = {}, directories: string[] = []) {
  const full = (path: string) => posix.resolve(root, path);
  const files = new Map(Object.entries(initial).map(([path, bytes]) => [full(path), Buffer.from(bytes)]));
  const dirs = new Set([root, ...directories.map(full)]);
  const reads: string[] = [], checksums: string[] = [], snapshots: string[] = [];
  const writes: {path: string; content: string; expectedHash: string | undefined}[] = [];
  let competingFile: Buffer | undefined;
  const exists = (target: string) => files.has(target) || dirs.has(target);
  const ok = (stdout = '') => ({ stdout, stderr: '', exitCode: 0 });
  const fail = (stderr = '') => ({ stdout: '', stderr, exitCode: 1 });
  const backend: ForwardingBackend = {
    workspace: { id: 'file-mutations', root, host: 'fixture' },
    list: async () => assert.fail('unexpected list'),
    async read(path) {
      reads.push(path);
      const bytes = files.get(full(path));
      assert.ok(bytes, `read of missing file: ${path}`);
      // Like the remote text reader, this strips the BOM and decodes malformed bytes lossily.
      return { content: new TextDecoder().decode(bytes), hash: version(bytes) };
    },
    async write(path, content, _signal, expectedHash) {
      writes.push({ path, content, expectedHash });
      const current = files.get(full(path));
      if (expectedHash !== undefined && (!current || expectedHash !== version(current))) {
        throw new Error('File changed on disk');
      }
      files.set(full(path), Buffer.from(content));
      return { content };
    },
    // Model only the remote command responses needed by these fixtures, without a local shell.
    async run(command) {
      if (command.includes('$HOME/.arw-snapshots')) {
        snapshots.push(command);
        return ok();
      }
      const paths = [...command.matchAll(/'(\/workspace[^']*)'/g)].map(match => match[1]);
      if (command.includes('realpath') && !command.includes(' mv ')) {
        const resolutions = [...command.matchAll(/realpath -([em]) -- '([^']+)'/g)];
        const mutable = resolutions.at(-1);
        const target = mutable ? mutable[2] : (paths.find(path => path !== root) ?? root);
        if (mutable?.[1] === 'e' && !exists(target) && !dirs.has(target)) return fail();
        return ok(`${root}\n${target}\n`);
      }
      const resolve = /&& realpath -([em]) -- '([^']+)'$/.exec(command);
      if (resolve) {
        const [, mode, target] = resolve;
        if (mode === 'e' && !exists(target)) return fail();
        return ok(`${root}\n${target}\n`);
      }
      const [target] = paths;
      if (/\bstat\b/.test(command)) {
        if (dirs.has(target)) return fail('Not a regular file');
        return ok(files.has(target) ? `${files.get(target)!.length}\n` : 'MISSING');
      }
      if (/\bsha256sum\b/.test(command)) {
        checksums.push(target);
        const bytes = files.get(target);
        return bytes ? ok(`${digest(bytes)}  -\n`) : fail('Missing checksum input');
      }
      const stage = /^\(umask 077; set -C; : > '([^']+)'\)$/.exec(command);
      if (stage) {
        const [, temporary] = stage;
        if (exists(temporary)) return fail('Staging file exists');
        files.set(temporary, Buffer.alloc(0));
        return ok();
      }
      const chunk = /^printf '%s' '([A-Za-z0-9+/=]+)' \| base64 -d >> '([^']+)'$/.exec(command);
      if (chunk) {
        const [, data, temporary] = chunk;
        const previous = files.get(temporary);
        assert.ok(previous, 'base64 chunk must be written to an existing staging file');
        files.set(temporary, Buffer.concat([previous, Buffer.from(data, 'base64')]));
        return ok();
      }
      const cleanup = /^rm -f -- '([^']+)'$/.exec(command);
      if (cleanup) {
        files.delete(cleanup[1]);
        return ok();
      }
      const move = /\bmv -([nf]T) -- '(.*?)' '(.*?)'/.exec(command);
      if (move) {
        const [, flags, source, destination] = move;
        const bytes = files.get(source);
        assert.ok(bytes, `move of missing source: ${source}`);
        if (exists(destination) && command.includes(`if test -e '${destination}'`)) return fail('Move destination exists');
        // Inject a competing create after any shell existence check, just before mv.
        if (competingFile) {
          assert.ok(!exists(destination), 'race fixture requires an initially absent destination');
          files.set(destination, competingFile);
          competingFile = undefined;
        }
        // GNU mv -n leaves both paths untouched; the command must detect that it didn't move.
        if (exists(destination) && flags === 'nT') return command.includes(`test ! -e '${source}'`) ? fail() : ok();
        if (dirs.has(destination)) return fail('Cannot replace a directory with a file');
        files.set(destination, bytes);
        files.delete(source);
        return ok();
      }
      if (command.startsWith('if test -d ')) return ok(dirs.has(target) ? 'DIRECTORY' : 'EXACT');
      assert.fail(`Unexpected remote command: ${command}`);
    },
  };
  const signal = new AbortController().signal;
  return {
    backend, reads, writes, checksums, snapshots,
    bytes: (path: string) => files.get(full(path)),
    filePaths: () => [...files.keys()].map(path => posix.relative(root, path)),
    createBeforeNextMove: (content: string) => { competingFile = Buffer.from(content); },
    write: (args: Record<string, unknown>) => fileOperation(backend, 'remote_write', { path: 'note.txt', ...args }, signal),
    move: (sourcePath: string, targetPath: string, overwrite?: boolean) =>
      fileOperation(backend, 'remote_move', { sourcePath, targetPath, overwrite }, signal),
  };
}

test('append preserves BOM, UTF-8 and exact whitespace and passes the read version to write', async () => {
  const original = Buffer.from('\ufeff你好 �\r\nwithout a final newline');
  const content = ' \t\r\n ';
  const f = fixture({ 'note.txt': original });
  await f.write({ append: true, content });
  const expected = Buffer.concat([original, Buffer.from(content)]);
  assert.deepEqual(f.bytes('note.txt'), expected);
  assert.deepEqual(f.reads, ['note.txt']);
  assert.deepEqual(f.checksums, [`${root}/note.txt`]);
  assert.deepEqual(f.writes, [{ path: 'note.txt', content: expected.toString(), expectedHash: version(original) }]);
});

test('append creates a missing file but version-checks an existing zero-byte file', async () => {
  const missing = fixture();
  const content = ' \r\n\t'.repeat(7000); // Spans more than one base64 chunk.
  const created = await missing.write({ append: true, content }) as { path: string; content: string; snapshotId: string };
  assert.equal(created.path, 'note.txt');
  assert.equal(created.content, content);
  assert.match(created.snapshotId, /^[a-f\d-]{36}$/);
  assert.deepEqual(missing.bytes('note.txt'), Buffer.from(content));
  assert.deepEqual(missing.filePaths(), ['note.txt']);
  assert.deepEqual(missing.reads, []);
  assert.deepEqual(missing.checksums, []);
  assert.deepEqual(missing.writes, []);

  const empty = fixture({ 'note.txt': '' });
  await empty.write({ append: true, content: 'first' });
  assert.deepEqual(empty.bytes('note.txt'), Buffer.from('first'));
  assert.deepEqual(empty.reads, ['note.txt']);
  assert.deepEqual(empty.checksums, [`${root}/note.txt`]);
  assert.deepEqual(empty.writes, [{ path: 'note.txt', content: 'first', expectedHash: version(Buffer.alloc(0)) }]);
});

test('missing append does not clobber a concurrent create and cleans up its staging file', async () => {
  const f = fixture();
  f.createBeforeNextMove('concurrent contents');
  await assert.rejects(f.write({ append: true, content: 'own contents' }));
  assert.deepEqual(f.bytes('note.txt'), Buffer.from('concurrent contents'));
  assert.deepEqual(f.filePaths(), ['note.txt']);
  assert.deepEqual(f.writes, []);
});

test('append rejects non-boolean values and replace still requires allowEmpty for blank content', async () => {
  const f = fixture({ 'note.txt': 'original' });
  await assert.rejects(f.write({ append: 'true', content: 'suffix' }), /append.*boolean/i);
  await assert.rejects(f.write({ content: '' }), /allow-empty|allowEmpty/i);
  await assert.rejects(f.write({ append: false, content: ' \n' }), /allow-empty|allowEmpty/i);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.bytes('note.txt'), Buffer.from('original'));

  await f.write({ append: false, content: ' \n', allowEmpty: true });
  assert.deepEqual(f.bytes('note.txt'), Buffer.from(' \n'));
  await f.write({ content: 'replacement' });
  assert.deepEqual(f.bytes('note.txt'), Buffer.from('replacement'));
  assert.deepEqual(f.reads, []);
});

test('append enforces the combined 5 MiB limit in UTF-8 bytes', async () => {
  const original = 'a'.repeat(limit - 3);
  const over = fixture({ 'note.txt': original });
  await assert.rejects(over.write({ append: true, content: '界!' }), /5 MiB/);
  assert.deepEqual(over.writes, []);
  assert.ok(over.bytes('note.txt')?.equals(Buffer.from(original)), 'rejected append preserves the original');

  const exact = fixture({ 'note.txt': original });
  await exact.write({ append: true, content: '界' });
  const bytes = exact.bytes('note.txt')!;
  assert.equal(bytes.length, limit);
  assert.equal(bytes.subarray(-3).toString(), '界');
});

test('append rejects a lossy decode rather than rewriting the original bytes', async () => {
  const original = Buffer.from([0x61, 0xff, 0x62]);
  const f = fixture({ 'note.txt': original });
  await assert.rejects(f.write({ append: true, content: 'suffix' }), /UTF-8|checksum|lossless/i);
  assert.deepEqual(f.checksums, [`${root}/note.txt`]);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.bytes('note.txt'), original);
});

test('append surfaces a version conflict from the backend writer', async () => {
  const concurrent = Buffer.from('external');
  const f = fixture({ 'note.txt': 'original' });
  const write = f.backend.write;
  f.backend.write = (...args) => {
    // Simulate a same-size change after the operation hashes the original bytes.
    concurrent.copy(f.bytes('note.txt')!);
    return write(...args);
  };
  await assert.rejects(f.write({ append: true, content: 'suffix' }), /changed on disk/i);
  assert.deepEqual(f.bytes('note.txt'), concurrent);
});

test('concurrent appends in one backend read and write in sequence', async () => {
  const f = fixture({ 'note.txt': 'original' });
  const write = f.backend.write;
  f.backend.write = async (...args) => {
    await new Promise<void>(resolve => setImmediate(resolve));
    return write(...args);
  };
  await Promise.all([
    f.write({ append: true, content: ' first' }),
    f.write({ append: true, content: ' second' }),
  ]);
  assert.deepEqual(f.bytes('note.txt'), Buffer.from('original first second'));
  assert.equal(f.writes[1].expectedHash, version(Buffer.from('original first')));
});

test('move rejects a directory destination that resolves elsewhere after classification', async () => {
  const f = fixture({ 'note.txt': 'source' }, ['link/destination', 'other/destination']);
  const run = f.backend.run;
  f.backend.run = async (command, ...args) => {
    if (command.endsWith("realpath -m -- '/workspace/link/destination/note.txt'")) {
      return { stdout: `${root}\n${root}/other/destination/note.txt\n`, stderr: '', exitCode: 0 };
    }
    return run(command, ...args);
  };
  await assert.rejects(f.move('note.txt', 'link/destination'), /Move destination changed/);
  assert.deepEqual(f.bytes('note.txt'), Buffer.from('source'));
  assert.equal(f.bytes('other/destination/note.txt'), undefined);
});

test('move joins the source basename to an existing directory, including the workspace root', async () => {
  const f = fixture({ 'from/note with spaces.txt': 'source' }, ['from', 'destination']);
  for (const [source, target, result, overwrite] of [
    ['from/note with spaces.txt', 'destination', 'destination/note with spaces.txt', true],
    ['destination/note with spaces.txt', '.', 'note with spaces.txt', undefined],
  ] as const) {
    assert.deepEqual(await f.move(source, target, overwrite), { moved: true });
    assert.equal(f.bytes(source), undefined);
    assert.deepEqual(f.bytes(result), Buffer.from('source'));
  }
  assert.deepEqual(f.snapshots, []);
});

test('move into a directory refuses basename collisions even with overwrite: true', async () => {
  for (const overwrite of [undefined, true]) {
    const f = fixture({ 'source/note.txt': 'source', 'destination/note.txt': 'occupied' }, ['source', 'destination']);
    await assert.rejects(f.move('source/note.txt', 'destination', overwrite), /exists|failed/i);
    assert.deepEqual(f.bytes('source/note.txt'), Buffer.from('source'));
    assert.deepEqual(f.bytes('destination/note.txt'), Buffer.from('occupied'));
    assert.deepEqual(f.snapshots, []);
  }
});

test('exact-path move defaults to no-clobber, but explicit overwrite keeps its snapshot', async () => {
  const f = fixture({ 'old.txt': 'source', 'occupied.txt': 'occupied' });
  assert.deepEqual(await f.move('old.txt', 'new.txt'), { moved: true });
  assert.equal(f.bytes('old.txt'), undefined);
  assert.deepEqual(f.bytes('new.txt'), Buffer.from('source'));
  await assert.rejects(f.move('new.txt', 'occupied.txt'), /exists|failed/i);
  assert.deepEqual(f.bytes('new.txt'), Buffer.from('source'));
  assert.deepEqual(f.bytes('occupied.txt'), Buffer.from('occupied'));
  assert.deepEqual(f.snapshots, []);

  assert.match((await f.move('new.txt', 'occupied.txt', true) as { snapshotId: string }).snapshotId, /^[a-f\d-]{36}$/);
  assert.equal(f.snapshots.length, 1);
  assert.equal(f.bytes('new.txt'), undefined);
  assert.deepEqual(f.bytes('occupied.txt'), Buffer.from('source'));
});

test('concurrent edits serialize and send the exact version read to the writer', async () => {
  const f=fixture({'note.txt':'alpha beta'})
  const edit=(oldText:string,newText:string)=>fileOperation(f.backend,'remote_edit',
    {path:'note.txt',edits:[{oldText,newText}]},new AbortController().signal)
  await Promise.all([edit('alpha','one'),edit('beta','two')])
  assert.equal(f.bytes('note.txt')?.toString(),'one two')
  assert.deepEqual(f.writes.map(w=>w.expectedHash),['alpha beta','one beta'].map(s=>version(Buffer.from(s))))
})

import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const cli = (...args: string[]) => promisify(execFile)(process.execPath, [resolve('dist/arw.cjs'),...args], {
  env: {...process.env, TABBY_CONFIG_DIRECTORY: '/missing/arw-help-config'},
});
const supported = ['workspaces','current-file','list','read','find-text','find-name','edit','write','create_file','create_dir','delete','chmod','move','upload','download','output','exec'];
const removed = ['search','find','list-many','read-many','batch','git-pull','git-push'];

test('help exposes only the public commands and works offline', async () => {
  const top = (await cli('--help')).stdout;
  for (const command of [...supported,...removed]) {
    const pattern = new RegExp(`(?<![\\w-])${command}(?![\\w-])`);
    if (supported.includes(command)) {
      assert.match(top,pattern);
      assert.match((await cli(command,'--help')).stdout,new RegExp(`^Usage: arw ${command}`));
    } else {
      assert.doesNotMatch(top,pattern);
      await assert.rejects(cli(command,'--help'), /Unsupported command/);
      await assert.rejects(cli(command), /Unsupported command/);
    }
  }
});

test('removed options and old command-specific aliases are rejected before connecting', async () => {
  for (const args of [
    ['list','--input','{}'], ['read','file','--workspace','other'], ['read','--path','file'],
    ['write','file','--content','text'], ['write','file','--file','local'], ['exec','--command','echo hello'],
    ['exec','--id','dummy','--file','-'], ['upload','-r','source','dest'], ['download','--recursive','source','dest'],
  ]) await assert.rejects(cli(...args), /Unknown option|Unsupported option|Pass a local file/);
});

test('command help documents the replacement syntax', async () => {
  assert.match((await cli('edit','--help')).stdout,/match exactly once/);
  assert.match((await cli('write','--help')).stdout,/PATH TEXT.*--append/);
  assert.match((await cli('output','--help')).stdout,/nextOffset/);
  assert.match((await cli('list','--help')).stdout,/--json-file/);
});

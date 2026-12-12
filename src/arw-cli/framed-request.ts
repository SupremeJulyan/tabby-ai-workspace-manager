import { randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { cliIpcRequest, readCliIpcConnection } from './cli-ipc';

function listItem(value: unknown, requirePath: boolean) {
  const item = value as {path?: string; limit?: number; cursor?: string | null} | undefined;
  if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some(key => !['path','limit','cursor'].includes(key)) ||
    ((requirePath || item.path !== undefined) && (typeof item.path !== 'string' || !item.path)) ||
    (item.limit !== undefined && (!Number.isInteger(item.limit) || item.limit < 1 || item.limit > 10000)) ||
    (item.cursor != null && (typeof item.cursor !== 'string' || item.cursor.length > 2048))) {
    throw new Error('Invalid list request: expected path, optional limit (1–10000) and cursor');
  }
  return {path:item.path, limit:item.limit, cursor:item.cursor ?? undefined};
}

function listArguments(args: Record<string, unknown>): object {
  const batch = Object.hasOwn(args, 'requests');
  let listArgs: object;
  if (batch) {
    if (Object.keys(args).length > 1) throw new Error('Pass batch paths, limits and cursors inside the JSON array');
    const requests = args.requests;
    if (!Array.isArray(requests) || requests.length < 1 || requests.length > 16) throw new Error('list requires 1 to 16 directory requests');
    listArgs = {requests:requests.map(item => listItem(item,true))};
  } else listArgs = listItem(args,false);
  return listArgs;
}

export async function framedRequest(configPath: string, cwd: string, id: string | undefined, name: string, args: Record<string, unknown>) {
  const requestArgs = name === 'remote_list' ? listArguments(args) : args;
  const config = await readCliIpcConnection(configPath);
  const invoke = async (name: string, args: object) => {
    const envelope = await cliIpcRequest<{result?: unknown}>(config, 'cli', {name, arguments: args});
    if (!envelope || !Object.hasOwn(envelope, 'result')) throw new Error('CLI IPC returned no result');
    return envelope.result;
  };
  if (name === 'list_remote_workspaces') {
    const result = await invoke(name, {});
    const list = Array.isArray(result) ? result : (result as {workspaces?: unknown})?.workspaces;
    if (!Array.isArray(list)) throw new Error('Invalid CLI IPC workspace list');
    return {result:{workspaces:list.map(({localRoot:_localRoot,...entry})=>entry)},failed:false};
  }
  let refresh: (() => Promise<void>) | undefined;
  if (id === undefined) {
    const directory = join(cwd, '.awm');
    const file = join(directory, 'workspace.json');
    const readMarker = async () => {
      if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid workspace binding directory');
      const info = await lstat(file);
      if (!info.isFile() || info.size > 65536) throw new Error('Invalid workspace binding file');
      return readFile(file, 'utf8');
    };
    const original = await readMarker().catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw new Error('No current-directory workspace binding; pass --id ID');
      throw error;
    });
    const marker = JSON.parse(original);
    if (marker?.version !== 2 || marker.kind !== 'remote' || typeof marker.workspaceId !== 'string' || !marker.workspaceId.trim() || marker.catalogPath !== undefined || marker.targetOnly !== undefined) {
      throw new Error('Invalid or native workspace binding for this connection; pass --id ID');
    }
    const discovered = await invoke('list_remote_workspaces', {});
    const list = Array.isArray(discovered) ? discovered : (discovered as {workspaces?: unknown})?.workspaces;
    if (!Array.isArray(list)) throw new Error('Invalid CLI IPC workspace list');
    id = marker.workspaceId;
    if (!list.some(entry => entry?.workspaceId === id)) {
      const canonical = await realpath(cwd);
      const matches = new Set<string>();
      for (const entry of list) {
        if (typeof entry?.localRoot !== 'string' || !isAbsolute(entry.localRoot) || typeof entry.workspaceId !== 'string' || !/^\S+$/.test(entry.workspaceId)) continue;
        const root = await realpath(entry.localRoot).catch(() => undefined);
        if (root === undefined) continue;
        const rel = relative(root, canonical);
        if (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)) matches.add(entry.workspaceId);
      }
      if (matches.size !== 1) throw new Error(`Expired workspace ID: ${matches.size ? 'multiple' : 'no'} active placeholder matches; pass --id ID`);
      id = [...matches][0];
      const recoveredId = id;
      refresh = async () => {
        const temp = `${file}.${randomUUID()}.tmp`;
        const current = await readMarker();
        if (current !== original) throw new Error('Workspace binding changed during recovery; pass --id ID');
        await writeFile(temp, JSON.stringify({...marker, workspaceId: recoveredId}, null, 2) + '\n', {flag: 'wx', mode: 0o600});
        try { await rename(temp, file); } finally { await unlink(temp).catch(() => undefined); }
      };
    }
  }
  if (!id?.trim()) throw new Error('Nonempty --id required');
  const result = await invoke(name, {...requestArgs, workspaceId:id});
  if (result === null && name === 'current_remote_file') return {result:null, failed:false};
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Invalid CLI IPC result');
  const output = result as Record<string, unknown>;
  if (output.status === 'error' || output.code) return {result:output, failed:true};
  if (name === 'remote_list' || (name === 'remote_read' && Object.hasOwn(args,'requests'))) {
    const key = Object.hasOwn(args,'requests') ? 'results' : 'entries';
    if (!Array.isArray(output[key])) throw new Error(`Invalid CLI IPC result: missing ${key}`);
  }
  const failed = (Array.isArray(output.results) && output.results.some(r => r?.status === 'error' || r?.ok === false)) ||
    output.status === 'no_matches' || (name === 'run_remote_command' && output.exitCode !== 0);
  if (!failed) await refresh?.();
  return {result:output, failed};
}

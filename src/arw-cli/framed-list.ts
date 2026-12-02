import { randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { cliIpcRequest, readCliIpcConnection } from './cli-ipc';

export async function framedList(configPath: string, cwd: string, id: string | undefined, requests: unknown) {
  if (!Array.isArray(requests) || requests.length < 1 || requests.length > 16 || requests.some(r =>
    !r || typeof r.path !== 'string' || !r.path || Object.keys(r).some(k => !['path','limit','cursor'].includes(k)) ||
    (r.limit !== undefined && (!Number.isInteger(r.limit) || r.limit < 1 || r.limit > 10000)) ||
    (r.cursor != null && (typeof r.cursor !== 'string' || r.cursor.length > 2048)))) {
    throw new Error('list --config requires 1 to 16 requests with path, optional limit (1–10000) and cursor');
  }
  const config = await readCliIpcConnection(configPath);
  const invoke = async (name: string, args: object) => {
    const envelope = await cliIpcRequest<{result?: unknown}>(config, 'cli', {name, arguments: args});
    if (!envelope || !Object.hasOwn(envelope, 'result')) throw new Error('CLI IPC returned no result');
    return envelope.result;
  };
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
  const result = await invoke('remote_list', {workspaceId: id, requests: requests.map(({path, limit, cursor}) => ({path, limit, cursor: cursor ?? undefined}))});
  if (!result || typeof result !== 'object') throw new Error('Invalid CLI IPC list result');
  const output = result as {status?: string; code?: unknown; message?: string; results?: {status?: string; ok?: boolean}[]};
  const operationFailed = output.status === 'error' || Boolean(output.code);
  if (!Array.isArray(output.results)) {
    // Preserve structured application errors and their exit status, without refreshing the marker.
    if (operationFailed) return {result, failed: true};
    throw new Error('Invalid CLI IPC list result: missing results');
  }
  const failed = operationFailed || output.results.some(r => r?.status === 'error' || r?.ok === false);
  if (!failed) await refresh?.();
  return {result, failed};
}

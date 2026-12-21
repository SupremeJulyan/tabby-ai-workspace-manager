import { assertArwTextSize } from './text-limit';
import { createHash, randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { RemotePathGuard } from '../security/remote-path';
import { shellQuote } from '../shared/shell-quote';
import type { ForwardingBackend } from './forwarding-server';
import { saveRemoteSnapshot } from './remote-snapshot';
import { agentActivity } from './agent-activity';

const defaultReadLength=8192,maxReadLength=65536

// Keep the read, version check, and write in one queue for each remote file.
// The backend version check still detects changes from outside this process.
const pendingWrites = new Map<string, Promise<void>>();
function serializeWrite<T>(key: string, write: () => Promise<T>): Promise<T> {
  const result = (pendingWrites.get(key) ?? Promise.resolve()).then(write);
  const tail = result.then(() => undefined, () => undefined);
  pendingWrites.set(key, tail);
  return result.finally(() => {
    if (pendingWrites.get(key) === tail) pendingWrites.delete(key);
  });
}

export function integer(value: unknown, fallback: number, min = 0, max = 10 * 1024 * 1024): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Expected integer between ${min} and ${max}`);
  return value;
}
export function text(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} must be a string`);
  return value;
}
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object');
  return value as Record<string, unknown>;
}
export function selectBytes(bytes:Buffer,offset:number,length:number) {
    // Round byte boundaries inward rather than returning broken UTF-8 characters.
    let start = Math.min(offset, bytes.length), end = Math.min(offset + length, bytes.length);
    while (start < end && (bytes[start] & 0xc0) === 0x80) start++;
    while (end > start && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    if (end === start && length > 0 && start < bytes.length) { end = start + 1; while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end++; }
    return { content: bytes.subarray(start, end).toString('utf8'), offset: start, nextOffset: end, totalBytes: bytes.length, truncated: end < bytes.length };
}

export function selectText(content: string, args: Record<string, unknown>) {
  const groups = [args.offset !== undefined || args.length !== undefined, args.head !== undefined, args.tail !== undefined, args.startLine !== undefined || args.lineCount !== undefined].filter(Boolean).length;
  if (groups > 1) throw new Error('Choose byte offsets, head, tail, or line selection');
  if (args.offset !== undefined || args.length !== undefined) {
    const bytes = Buffer.from(content);
    const offset = integer(args.offset, 0, 0, Number.MAX_SAFE_INTEGER), length = integer(args.length, 65536);
    return selectBytes(bytes,offset,length)
  }
  if (!groups) return { content };
  // Count without allocating one string per line, even for a tiny tail request.
  let totalLines=0
  for(let i=0;i<content.length;i++)if(content.charCodeAt(i)===10)totalLines++
  if(content && !content.endsWith('\n'))totalLines++
  const start = args.tail !== undefined ? Math.max(0,totalLines-integer(args.tail,0)) : args.head !== undefined ? 0 : integer(args.startLine,1,1)-1
  const count = args.head !== undefined ? integer(args.head,0) : args.tail !== undefined ? integer(args.tail,0) : integer(args.lineCount,200)
  const boundary=(line:number)=>{
    if(line>=totalLines)return content.length
    if(line<=totalLines/2){
      let at=0
      for(let i=0;i<line;i++)at=content.indexOf('\n',at)+1
      return at
    }
    let at=content.length
    for(let i=totalLines;i>line;i--)at=content.lastIndexOf('\n',at-1-(content[at-1]==='\n'?1:0))+1
    return at
  }
  return {content:content.slice(boundary(start),boundary(start+count)),startLine:start+1,totalLines,truncated:start+count<totalLines};
}

export async function fileOperation(backend: ForwardingBackend, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
  const run = async (command: string) => {
    signal.throwIfAborted();
    const result = object(await backend.run(command, signal));
    if (result.exitCode !== 0) throw new Error(String(result.stderr || 'Remote file operation failed'));
    return result;
  };
  const guard = new RemotePathGuard(backend.workspace.root, async (command, currentSignal) => object(await backend.run(command, currentSignal ?? signal)) as unknown as {stdout: string; stderr: string; exitCode: number});
  const path = () => text(args.path, 'path');
  const readText = async (input: string) => {
    if (backend.fileSize) assertArwTextSize(await backend.fileSize(input, signal));
    const result = object(await backend.read(input, signal));
    assertArwTextSize(Buffer.byteLength(text(result.content, 'content')));
    return result;
  };
  const resolveMutable = async (input: string, missing = false) => {
    const target = await guard.resolve(input, true, signal);
    if (!missing) await guard.resolve(input, false, signal);
    const root = await guard.resolve('.', false, signal);
    if (target === root) throw new Error('Cannot mutate workspaceRoot');
    return target;
  };
  const mutable = async (input: string, missing = false) => shellQuote(await resolveMutable(input, missing));
  const snapshot = async (targets: string[]) =>
    saveRemoteSnapshot(run, await guard.resolve('.', false, signal), name, targets, false, ids => agentActivity.expireSnapshots(ids));
  const createFile = async (input: string, resolved: string, content: string) => {
    const target = shellQuote(resolved);
    const temporary = shellQuote(resolved + '.arw-' + randomUUID() + '.tmp');
    let created = false;
    try {
      await run(`(umask 077; set -C; : > ${temporary})`); created = true;
      const data = Buffer.from(content).toString('base64');
      for (let offset = 0; offset < data.length; offset += 32768) await run(`printf '%s' ${shellQuote(data.slice(offset, offset + 32768))} | base64 -d >> ${temporary}`);
      if (await guard.resolve(input, true, signal) !== resolved) throw new Error('Remote path changed');
      await run(`if test -e ${target} || test -L ${target}; then printf '%s\\n' 'File already exists' >&2; exit 1; fi; mv -nT -- ${temporary} ${target} && test ! -e ${temporary}`);
    } finally { if (created) await run(`rm -f -- ${temporary}`).catch(() => undefined); }
  };
  switch (name) {
    case 'remote_read': {
      const input=path(),hasLineSelection=['head','tail','startLine','lineCount'].some(key=>args[key]!==undefined)
      if(!hasLineSelection&&backend.fileSize&&backend.readRange){
        const offset=integer(args.offset,0,0,Number.MAX_SAFE_INTEGER),length=integer(args.length,defaultReadLength,4,maxReadLength)
        const fileSize=await backend.fileSize(input,signal)
        if(!Number.isSafeInteger(fileSize)||fileSize<0)throw new Error('Invalid file size')
        assertArwTextSize(fileSize);
        if(offset>fileSize)throw new Error('Offset exceeds file size')
        const bytes=await backend.readRange(input,offset,length,signal)
        let controls=0
        for(const value of bytes)if(value===0||value<32&&![8,9,10,12,13].includes(value))controls++
        if(bytes.includes(0)||bytes.length&&controls/bytes.length>.1)throw new Error('Binary content; use remote_download')
        const content=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes,{stream:offset+bytes.length<fileSize})
        const consumed=Buffer.byteLength(content),nextOffset=offset+consumed
        const truncated=nextOffset<fileSize
        return {path:input,content,offset,bytes:consumed,nextOffset,fileSize,truncated,complete:!truncated,fullFile:offset===0&&!truncated}
      }
      const result = await readText(input);
      const selected=selectText(text(result.content, 'content'), args)
      const complete=selected.truncated!==true&&result.truncated!==true;
      const fullFile=complete&&(!('startLine' in selected)||selected.startLine===1)&&(!('offset' in selected)||selected.offset===0);
      const file={...result}
      delete file.hash
      return { path: input, ...file, ...selected, complete, fullFile };
    }
    case 'remote_list': {
      const result = object(await backend.list(text(args.path ?? '.', 'path'), signal));
      if (!Array.isArray(result.entries)) throw new Error('Invalid directory response');
      if (args.cursor !== undefined && !/^\d+$/.test(text(args.cursor, 'cursor'))) throw new Error('Invalid cursor');
      const offset = args.cursor === undefined ? 0 : integer(Number(text(args.cursor, 'cursor')), 0);
      const limit = integer(args.limit, 100, 1, 10000);
      const end = offset + limit;
      const truncated=result.truncated===true||end<result.entries.length
      return { ...result, entries: result.entries.slice(offset, end), truncated, complete:!truncated,
        ...(end < result.entries.length ? { nextCursor: String(end) } : {}) };
    }
    case 'remote_write': {
      const input = path(), content = text(args.content, 'content');
      const contentBytes = Buffer.byteLength(content);
      assertArwTextSize(contentBytes);
      if (args.append !== undefined && typeof args.append !== 'boolean') throw new Error('append must be a boolean');
      if (args.allowEmpty !== undefined && typeof args.allowEmpty !== 'boolean') throw new Error('allowEmpty must be a boolean');
      if (!args.append && !content.trim() && args.allowEmpty !== true) throw new Error('write replaces the ENTIRE file. Empty or whitespace-only content requires --allow-empty (JSON: allowEmpty: true). Use edit for partial changes.');
      const target = await resolveMutable(input, true);
      return serializeWrite(JSON.stringify([backend.workspace.host, target]), async () => {
        if (await guard.resolve(input, true, signal) !== target) throw new Error('Remote path changed');
        const quoted = shellQuote(target);
        const existing = await run(`if test -f ${quoted}; then stat -c '%s' -- ${quoted}; elif test ! -e ${quoted} && test ! -L ${quoted}; then printf 'MISSING'; else printf '%s\\n' 'Can only write a regular file' >&2; exit 1; fi`);
        const sizeText = text(existing.stdout, 'file size').trim();
        const missing = sizeText === 'MISSING';
        const size = missing ? 0 : /^\d+$/.test(sizeText) ? Number(sizeText) : NaN;
        if (!Number.isSafeInteger(size)) throw new Error('Invalid file size');
        assertArwTextSize(size + (args.append ? contentBytes : 0));

        let replacement = content, expectedHash: string | undefined;
        if (args.append && !missing) {
          const original = await readText(input);
          let prefix = text(original.content, 'content');
          expectedHash = text(original.hash, 'file hash');
          if (!expectedHash || original.truncated === true) throw new Error('Cannot append without a complete versioned read');
          // Text decoders can strip a BOM or replace invalid UTF-8. Verify the prefix
          // against the remote bytes before using a version-checked replacement.
          const contentHash = /^sftp-sha256:([a-f0-9]{64})$/.exec(expectedHash);
          const digest = contentHash?.[1] ?? text((await run(`sha256sum < ${quoted}`)).stdout, 'file checksum').split(/\s/, 1)[0];
          const hash = (value: string) => createHash('sha256').update(value).digest('hex');
          if (hash(prefix) !== digest) {
            prefix = '\ufeff' + prefix;
            if (hash(prefix) !== digest) throw new Error('Cannot append: remote content changed or is not lossless UTF-8 text');
          }
          replacement = prefix + content;
          assertArwTextSize(Buffer.byteLength(replacement));
        }
        const snapshotId = await snapshot([target]);
        if (args.append && missing) {
          // Do not truncate a destination created after our initial stat.
          await createFile(input, target, content);
          return { path: input, content, snapshotId };
        }
        const result = object(await backend.write(input, replacement, signal, expectedHash));
        delete result.hash;
        return { ...result, snapshotId };
      });
    }
    case 'remote_edit': {
      const input = path();
      if (!Array.isArray(args.edits) || !args.edits.length || args.edits.length > 100) throw new Error('edits must contain 1 to 100 replacements');
      const edits=args.edits
      const target = await resolveMutable(input);
      return serializeWrite(JSON.stringify([backend.workspace.host,target]),async()=>{
        const original = await readText(input);
        if(original.truncated===true)throw new Error('Cannot edit a truncated file');
        let content = text(original.content, 'content');
        for (const value of edits) {
          const edit = object(value);
          if (Object.keys(edit).some(key => !['oldText', 'newText'].includes(key))) throw new Error('Unsupported edit field');
          const old = text(edit.oldText, 'oldText'), replacement = text(edit.newText, 'newText');
          const index = content.indexOf(old);
          if (!old || index < 0 || content.indexOf(old, index + 1) >= 0) throw new Error('oldText must match exactly once');
          content = content.slice(0, index) + replacement + content.slice(index + old.length);
          assertArwTextSize(Buffer.byteLength(content));
        }
        if(await guard.resolve(input,false,signal)!==target)throw new Error('Remote path changed');
        const snapshotId = await snapshot([target]);
        const result=object(await backend.write(input, content, signal, typeof original.hash==='string'?original.hash:undefined));delete result.hash
        return { ...result, snapshotId };
      });
    }
    case 'remote_create': {
      const input = path();
      const target = await resolveMutable(input, true);
      if (args.type === 'directory') {
        if (args.content !== undefined) throw new Error('Directories cannot have content');
        await run(`mkdir -p -- ${shellQuote(posix.dirname(target))} && mkdir -- ${shellQuote(target)}`);
      } else if (args.type === 'file') {
        const content = text(args.content ?? '', 'content');
        assertArwTextSize(Buffer.byteLength(content));
        await run(`mkdir -p -- ${shellQuote(posix.dirname(target))}`);
        await createFile(input, target, content);
      } else throw new Error('type must be file or directory');
      return { path: input, created: true };
    }
    case 'remote_create_file':
      return fileOperation(backend, 'remote_create', {...args,type:'file'}, signal);
    case 'remote_create_dir':
      return fileOperation(backend, 'remote_create', {...args,type:'directory'}, signal);
    case 'remote_delete': {
      if (args.recursive !== undefined && typeof args.recursive !== 'boolean') throw new Error('recursive must be boolean');
      if (args.force !== undefined && typeof args.force !== 'boolean') throw new Error('force must be boolean');
      const resolved = await resolveMutable(path());
      const target = shellQuote(resolved);
      const snapshotId = args.force ? undefined : await snapshot([resolved]);
      await run(args.recursive ? `rm -r -- ${target}` : `if test -d ${target}; then rmdir -- ${target}; else rm -- ${target}; fi`);
      return { deleted: true, path: path(), ...(snapshotId ? {snapshotId} : {}) };
    }
    case 'remote_chmod': {
      const mode = text(args.mode, 'mode');
      if (!/^[0-7]{3}$/.test(mode)) throw new Error('mode must be three octal digits');
      await run(`chmod ${mode} -- ${await mutable(path())}`);
      return { path: path(), mode };
    }
    case 'remote_move': {
      if (args.overwrite !== undefined && typeof args.overwrite !== 'boolean') throw new Error('overwrite must be boolean');
      const resolvedSource = await resolveMutable(text(args.sourcePath, 'sourcePath'));
      const targetPath = text(args.targetPath, 'targetPath');
      const requestedTarget = await guard.resolve(targetPath, true, signal);
      const destinationType = await run(`if test -d ${shellQuote(requestedTarget)}; then printf 'DIRECTORY'; else printf 'EXACT'; fi`);
      const intoDirectory = destinationType.stdout === 'DIRECTORY';
      if (!intoDirectory && destinationType.stdout !== 'EXACT') throw new Error('Invalid move destination type');
      const basename = posix.basename(resolvedSource);
      const resolvedTarget = await resolveMutable(intoDirectory ? posix.join(targetPath, basename) : targetPath, true);
      const expectedTarget = intoDirectory ? posix.join(requestedTarget, basename) : requestedTarget;
      if (resolvedTarget !== expectedTarget) throw new Error('Move destination changed');
      const source = shellQuote(resolvedSource);
      const target = shellQuote(resolvedTarget);
      const validate = `test ! -L ${source} && test "$(realpath -e -- ${source})" = ${source} && test "$(realpath -m -- ${target})" = ${target} || { printf '%s\\n' 'Move path changed' >&2; exit 1; };`;
      // Keep ARW's explicit exact-path overwrite and its recovery snapshot. A
      // directory destination always uses SAFS's non-replacing move semantics.
      if (args.overwrite && !intoDirectory) {
        const snapshotId = await snapshot([resolvedSource, resolvedTarget]);
        await run(`${validate} test ! -L ${target} && mv -fT -- ${source} ${target}`);
        return { moved: true, snapshotId };
      }
      // -T prevents a second directory interpretation; -n also protects a
      // destination created between the existence check and the rename.
      await run(`${validate} if test -e ${target} || test -L ${target}; then printf '%s\\n' 'Move destination already exists' >&2; exit 1; fi; mv -nT -- ${source} ${target} && test ! -e ${source}`);
      return { moved: true };
    }
    case 'remote_search': {
      const query = text(args.query, 'query'), mode = text(args.mode ?? 'content', 'mode');
      if (!['content', 'files', 'count', 'names'].includes(mode)) throw new Error('mode must be content, files, count, or names');
      for (const key of ['ignoreCase', 'fixedStrings']) if (args[key] !== undefined && typeof args[key] !== 'boolean') throw new Error(`${key} must be boolean`);
      const glob = (pattern: string) => new RegExp('^' + pattern.split('').map(c => c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('') + '$', args.ignoreCase ? 'i' : '');
      const matcher = mode === 'names' ? glob(query) : undefined;
      const patterns = query.split('\n');
      const expressions = mode === 'names' || args.fixedStrings ? [] : patterns.map(pattern => new RegExp(pattern, args.ignoreCase ? 'i' : ''));
      const literals = args.ignoreCase ? patterns.map(pattern => pattern.toLowerCase()) : patterns;
      const matchesLine=(line:string)=>{
        if(!args.fixedStrings)return expressions.some(expression=>expression.test(line))
        const candidate=args.ignoreCase?line.toLowerCase():line
        return literals.some(pattern=>candidate.includes(pattern))
      }
      const context = integer(args.contextLines, 0, 0, Number.MAX_SAFE_INTEGER);
      if (context && mode !== 'content') throw new Error('contextLines requires content mode');
      const limit = integer(args.limit, 100, 1, 1000);
      const excluded = args.excludeDirs === undefined ? ['.git', 'node_modules'] : args.excludeDirs;
      if (!Array.isArray(excluded) || excluded.some(value => typeof value !== 'string')) throw new Error('excludeDirs must be a string array');
      const include = args.include === undefined ? undefined : glob(text(args.include, 'include'));
      const queue = [text(args.path ?? '.', 'path')], results: unknown[] = [];
      const timeout = AbortSignal.timeout(30_000);
      const searchSignal = AbortSignal.any([signal, timeout]);
      let skippedFiles = 0, truncated = false;
      try {
      while (queue.length && results.length < limit) {
        searchSignal.throwIfAborted();
        const listing = object(await backend.list(queue.shift()!, searchSignal));
        if (listing.truncated) truncated = true;
        if (!Array.isArray(listing.entries)) throw new Error('Invalid directory response');
        for (const value of listing.entries) {
          searchSignal.throwIfAborted();
          const entry = object(value);
          if (entry.symlink) continue;
          const input = text(entry.path, 'entry.path'), basename = text(entry.name, 'entry.name');
          if (entry.directory) { if (!excluded.includes(basename)) queue.push(input); continue; }
          if (include && !include.test(basename)) continue;
          if (mode === 'names') { if (matcher!.test(basename)) results.push({ path: input }); }
          else {
            let file: Record<string, unknown>;
            try { file = object(await backend.read(input, searchSignal)); }
            catch (error) {
              if (/binary|UTF-8|encoded data|too large|limited to|上限|二进制/i.test(String(error))) { skippedFiles++; continue; }
              throw error;
            }
            const content = text(file.content, 'content');
            // Track only the offsets needed for leading context. Do not retain
            // a line array or one match object per hit in count mode.
            let hits=0,lineNumber=0,through=0
            const emit=(from:number,to:number,number:number,matched:boolean)=>{
              // Copy short excerpts so a result cannot pin its entire source string.
              const excerpt=Buffer.from(content.slice(from,to)).toString('utf8')
              results.push({path:input,line:number,text:excerpt,...(matched?{}:{context:true})})
            }
            for(let start=0;start<content.length;){
              const newline=content.indexOf('\n',start)
              const end=newline<0?content.length:newline
              const matched=matchesLine(content.slice(start,end))
              lineNumber++
              if(matched){
                hits++
                if(mode==='files')break
              }
              if(mode==='content'){
                if(matched){
                  // Walk back only across context that has not already been emitted.
                  let first=lineNumber,from=start
                  while(first>through+1&&first>lineNumber-context&&from>0){
                    from=from===1?0:content.lastIndexOf('\n',from-2)+1
                    first--
                  }
                  for(let n=first;n<lineNumber&&results.length<limit;n++){
                    const to=content.indexOf('\n',from)
                    emit(from,to,n,false)
                    from=to+1
                  }
                  through=lineNumber+context
                }
                if(lineNumber<=through&&results.length<limit)emit(start,end,lineNumber,matched)
                if(results.length>=limit)break
              }
              start=end+1
            }
            if(hits&&mode!=='content')results.push({path:input,...(mode==='count'?{count:hits}:{})})
          }
          if (results.length >= limit) { truncated = true; break; }
        }
      }
      } catch (error) {
        signal.throwIfAborted();
        if (!timeout.aborted) throw error;
        truncated = true;
      }
      const incomplete=truncated||queue.length>0||skippedFiles>0
      return { results: results.slice(0, limit), truncated: incomplete, complete:!incomplete, skippedFiles, timedOut: timeout.aborted };
    }
    default: throw new Error('Unsupported CLI operation');
  }
}

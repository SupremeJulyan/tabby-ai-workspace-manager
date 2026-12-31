import { t } from '../shared/i18n';
import { createServer, type Server } from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { NAMED_PIPE_PREFIX, type IpcConnection } from './ipc-client';
import { redactSensitiveText } from '../shared/redact';
import { failure } from './recovery';
import { assertCommandAllowed, CommandPolicyError } from '../security/command-policy';
import { appendAudit, AuditEntry } from '../security/audit';
import { workspaceCatalogPath } from './workspace-catalog';
import { CommandPathError, RemotePathError, RemotePathGuard } from '../security/remote-path';
import { commands } from './commands';
import { fileOperation, integer, object, text, selectBytes } from './operations';
import { agentActivity, ActivityAborted } from './agent-activity';
import { arwTextLimit } from './text-limit';
import { remoteSnapshotDiffCommand, remoteSnapshotRestoreCommand } from './remote-snapshot';
import { remoteHomePaths } from './home-path';

export interface ForwardingBackend {
  activityScope?: string;
  workspace: { id: string; root: string; host: string };
  list(path: string, signal: AbortSignal): Promise<unknown>;
  fileSize?(path:string,signal:AbortSignal):Promise<number>;
  readRange?(path:string,offset:number,length:number,signal:AbortSignal):Promise<Uint8Array>;
  read(path: string, signal: AbortSignal): Promise<unknown>;
  write(path: string, content: string, signal: AbortSignal, expectedHash?: string): Promise<unknown>;
  run(command: string, signal: AbortSignal, options?: {maxBytes?: number; interruptible?:boolean}): Promise<unknown>;
  terminalOnly?():boolean;
  onRequestFinished?(operation:string,error?:unknown):void;
  git?(direction:'pull'|'push',path:string,signal:AbortSignal):Promise<unknown>;
  copy?(args: Record<string, unknown>, signal: AbortSignal, lifetime?: AbortSignal): Promise<unknown>;
  validateCommand?(command: string, signal: AbortSignal): Promise<void>;
}

// Keep paginated output across reconnects without pinning entire command results.
type CachedOutput={workspaceId:string;stdout:Buffer;stderr:Buffer;timer:ReturnType<typeof setTimeout>}
const retainedOutputs=new Map<string,CachedOutput>()
const outputBudget=24*1024*1024
let retainedBytes=0
function releaseOutput(id:string){
  const entry=retainedOutputs.get(id)
  if(!entry)return
  clearTimeout(entry.timer)
  retainedBytes-=entry.stdout.length+entry.stderr.length
  retainedOutputs.delete(id)
}
function retainOutput(id:string,workspaceId:string,stdout:Buffer,stderr:Buffer){
  const size=stdout.length+stderr.length
  if(size>outputBudget)throw new Error('Command output exceeds cache capacity')
  const sameWorkspace:string[]=[]
  for(const [key,entry] of retainedOutputs)if(entry.workspaceId===workspaceId)sameWorkspace.push(key)
  if(sameWorkspace.length>=4)releaseOutput(sameWorkspace[0])
  while(retainedBytes+size>outputBudget)releaseOutput(retainedOutputs.keys().next().value!)
  const timer=setTimeout(()=>releaseOutput(id),600_000)
  timer.unref?.()
  retainedOutputs.set(id,{workspaceId,stdout,stderr,timer})
  retainedBytes+=size
}

function requestError(error:unknown) {
  if (error instanceof ActivityAborted) return {
    status:'error', code:'ARW_ABORTED', exitCode:130, retryable:false, message:error.message,
    hint:'Do not retry automatically. Check for partial changes and any remaining remote processes.'
  };
  if (!(error instanceof CommandPathError)) {
    const denied = error instanceof CommandPolicyError || error instanceof RemotePathError;
    const result = failure(policyErrorMessage(error), denied ? 'POLICY_DENIED' : undefined);
    if (error instanceof CommandPolicyError) return {...result, phase:'preflight', commandExecuted:false};
    return result;
  }
  return {status:'error', code:error.code, phase:'preflight', commandExecuted:false,
    operation:error.operation, path:redactSensitiveText(error.path), retryable:error.retryable,
    hint:error.hint, message:redactSensitiveText(error.message)};
}

function policyErrorMessage(error:unknown):string {
  const message=redactSensitiveText(error instanceof Error?error.message:String(error));
  const workspaceBoundary=(error instanceof CommandPolicyError&&/outside-workspace/.test(message))
    ||(error instanceof RemotePathError&&/(outside workspaceRoot|escapes workspaceRoot)/.test(message));
  return workspaceBoundary
    ?`${message}. This request was blocked before execution. Keep the current agent session open and retry using paths inside the current workspace root. Do not bypass this boundary.`
    :message;
}

/** Authenticated local CLI bridge. No MCP protocol. */
export class ForwardingServer {
  private server?: Server;
  private readonly activityOwner = {}
  private controller = new AbortController();
  private token = randomBytes(32).toString('hex');
  private endpoint?: IpcConnection;
  private socketDirectory?: string;
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  constructor(private backend: ForwardingBackend,
    private auditFile = join(dirname(workspaceCatalogPath()), 'audit.jsonl')) {}
  get connection(): IpcConnection { if (!this.endpoint) throw new Error('Forwarding is not enabled'); return {...this.endpoint}; }

  start(): Promise<void> {
    if(this.stopping)return this.stopping.then(()=>this.start());
    if(this.server)return Promise.resolve();
    return this.starting??=(this.listen().finally(()=>{this.starting=undefined}));
  }

  private async listen(): Promise<void> {
    this.token=randomBytes(32).toString('hex');
    const server = createServer(async (request, response) => {
      const reply = (status: number, value: unknown) => {
        if (response.destroyed) return;
        response.writeHead(status, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(value));
      };
      if (this.controller.signal.aborted) { reply(503, { error: 'Forwarding disabled' }); return; }
      if (request.headers.host !== 'arw.local' || request.headers.origin!==undefined) {
        reply(403, { error: 'Host or origin not allowed' }); return;
      }
      if (request.url !== '/cli' || request.headers.authorization !== `Bearer ${this.token}`) {
        reply(401, { error: 'Unauthorized' }); return;
      }
      if (request.method !== 'POST') { reply(405, { error: 'Method not allowed' }); return; }
      let input: { name?: unknown; arguments?: unknown };
      try {
        const chunks: Buffer[] = []; let length = 0;
        for await (const value of request) {
          length += value.length;
          // JSON may escape each UTF-8 byte as six ASCII characters.
          if (length > 6 * arwTextLimit + 64 * 1024) { reply(413, { error: 'Request too large' }); return; }
          chunks.push(value);
        }
        input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error();
      } catch { reply(400, { error: 'Invalid JSON request' }); return; }
      try {
        const result = await this.invoke(input);
        this.controller.signal.throwIfAborted();
        reply(200, { result });
      } catch (error) {
        reply(200, {result:requestError(error)});
      }
    });
    server.requestTimeout = 30_000;
    server.headersTimeout = 10_000;
    this.controller = new AbortController();
    let socketPath: string;
    try {
      if(process.platform==='win32')socketPath=NAMED_PIPE_PREFIX+randomUUID();
      else {
        const base=Buffer.byteLength(join(tmpdir(),'arw-XXXXXX','cli.sock'))<=100?tmpdir():'/tmp';
        this.socketDirectory=await mkdtemp(join(base,'arw-'));
        await chmod(this.socketDirectory,0o700);
        socketPath=join(this.socketDirectory,'cli.sock');
      }
      await new Promise<void>((resolve,reject)=>{
        server.once('error',reject);
        server.listen({path:socketPath,readableAll:false,writableAll:false},()=>{server.off('error',reject);resolve()});
      });
      if(process.platform!=='win32')await chmod(socketPath,0o600);
      this.server=server;
      this.endpoint={version:2,socketPath,token:this.token};
    }catch(error){
      server.closeAllConnections();
      if(server.listening)await new Promise<void>(resolve=>server.close(()=>resolve()));
      if(this.socketDirectory)await rm(this.socketDirectory,{recursive:true,force:true});
      this.socketDirectory=undefined;
      throw error;
    }
  }

  private activeRequests=0;
  private paused=false;
  pauseWhenIdle():boolean {
    if(this.activeRequests>0)return false;
    this.paused=true;
    return true;
  }

  private restoringSnapshot = false;

  private async invoke(input: { name?: unknown; arguments?: unknown }, parent = this.controller.signal): Promise<unknown> {
    if(this.restoringSnapshot)throw new Error('A snapshot restore is in progress');
    if(this.paused)throw new Error(t("转发正在重建，请稍后重试"));
    this.activeRequests++;
    const controller = new AbortController();
    const signal = AbortSignal.any([parent, controller.signal]);
    const activityId = agentActivity.start(this.backend.workspace, input, this.backend.activityScope,
      () => controller.abort(new ActivityAborted()));
    try {
      const result = await this.invokeAudited(input, signal, activityId);
      this.reportRequest(input.name);
      const value = result && typeof result === 'object' ? result as Record<string, unknown> : {};
      const before = value.snapshotId;
      const operation=input.name
      const expected=operation==='remote_delete'?'missing':
        (operation==='remote_write'||operation==='remote_edit')&&typeof value.content==='string'
          ?createHash('sha256').update(value.content).digest('hex'):undefined
      const loadDiff = typeof before === 'string'
        ? async () => {
          signal.throwIfAborted();
          if(this.backend.terminalOnly?.())throw new Error(t('请先关闭终端模式，再操作快照。'))
          const previewSignal = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
          const guard = new RemotePathGuard(this.backend.workspace.root, async (command, currentSignal) =>
            await this.backend.run(command, currentSignal ?? previewSignal) as {stdout:string;stderr:string;exitCode:number});
          const root = await guard.resolve('.', false, previewSignal);
          const diff = object(await this.backend.run(remoteSnapshotDiffCommand(root, before), previewSignal, {maxBytes:256*1024}));
          if (diff.exitCode !== 0 && diff.truncated !== true) throw new Error(t('无法读取快照差异'));
          const content = String(diff.stdout ?? '');
          return diff.truncated === true ? content + '\n…' : content;
        } : undefined;
      const restore = typeof before === 'string' ? async () => {
        signal.throwIfAborted();
        if(this.backend.terminalOnly?.())throw new Error(t('请先关闭终端模式，再操作快照。'))
        if (this.paused || this.restoringSnapshot || this.activeRequests) throw new Error(t('工作区正忙，请稍后再试'));
        if((operation==='remote_write'||operation==='remote_edit')&&!expected)throw new Error(t('无法确认写入后的文件版本，已取消还原。'))
        this.restoringSnapshot = true;
        this.activeRequests++;
        try {
          const guard = new RemotePathGuard(this.backend.workspace.root, async (command, currentSignal) =>
            await this.backend.run(command, currentSignal ?? signal) as {stdout:string;stderr:string;exitCode:number});
          const root = await guard.resolve('.', false, signal);
          const restored = object(await this.backend.run(remoteSnapshotRestoreCommand(root, before, expected), signal));
          if(restored.exitCode!==0&&String(restored.stderr).includes('ARW_RESTORE_CONFLICT'))throw new Error(t('文件在 AI 操作后已变化，已取消还原。请先查看差异。'))
          if (restored.exitCode !== 0) throw new Error(String(restored.stderr || t('无法还原快照')));
          this.reportRequest(operation);
        } finally {
          this.activeRequests--;
          this.restoringSnapshot = false;
        }
      } : undefined;
      agentActivity.finish(activityId, result, undefined, false, loadDiff, restore, this.activityOwner);
      if(signal.aborted&&typeof before==='string')agentActivity.expireSnapshots([before])
      return result;
    } catch (error) {
      if (error instanceof ActivityAborted) {
        agentActivity.finish(activityId, requestError(error));
        throw error;
      }
      if(!(error instanceof CommandPolicyError)&&!(error instanceof RemotePathError)&&!(error instanceof CommandPathError))this.reportRequest(input.name,error);
      agentActivity.finish(activityId, undefined, error, error instanceof CommandPolicyError || error instanceof RemotePathError);
      throw error;
    } finally {this.activeRequests--;}
  }

  private reportRequest(operation:unknown,error?:unknown):void {
    if(typeof operation!=='string'||['list_remote_workspaces','remote_output','arw_cli_batch'].includes(operation))return;
    try{this.backend.onRequestFinished?.(operation,error)}catch{/* Status rendering must not change request results. */}
  }

  private async invokeAudited(input: { name?: unknown; arguments?: unknown }, signal: AbortSignal, activityId: number): Promise<unknown> {
    const args = input.arguments as Record<string, unknown> | undefined;
    const entry: AuditEntry = { workspaceId: this.backend.workspace.id,
      operation: typeof input.name === 'string' && Object.values(commands).some(command => command.tool === input.name) ? input.name : 'invalid',
      outcome: 'requested', requestId: randomUUID(),
      command: typeof args?.command === 'string' ? args.command : undefined,
      path: typeof args?.path === 'string' ? args.path : undefined };
    await appendAudit(this.auditFile, entry);
    let result: unknown;
    try {
      try {
        result = await this.invokeValidated(input, signal);
        signal.throwIfAborted();
      } finally {
        agentActivity.endExecution(activityId);
      }
    } catch (error) {
      const cause = signal.reason instanceof ActivityAborted ? signal.reason : error;
      const outcome = cause instanceof ActivityAborted ? 'aborted'
        : cause instanceof CommandPolicyError || cause instanceof RemotePathError ? 'denied' : 'failed';
      try {
        await appendAudit(this.auditFile, {...entry, outcome});
      } catch { throw new Error('Request failed and its final audit record could not be written. Check state before retrying mutations.'); }
      throw cause;
    }
    try { await appendAudit(this.auditFile, {...entry, outcome: 'completed'}); }
    catch { throw new Error('Operation may have completed but its final audit record could not be written. Do not automatically retry mutations.'); }
    return result;
  }

  private async invokeValidated(input: { name?: unknown; arguments?: unknown }, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    const workspace = this.backend.workspace;
    if (input.name === 'list_remote_workspaces') return { workspaces: [{
      workspaceId: workspace.id, workspaceRoot: workspace.root, host: workspace.host,
    }] };
    const args = input.arguments;
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments must be an object');
    const values = args as Record<string, unknown>;
    if (values.workspaceId !== workspace.id) throw new Error('Workspace is unavailable; run arw workspaces again');
    if(this.backend.terminalOnly?.()&&!['run_remote_command','remote_output'].includes(String(input.name)))throw new CommandPolicyError("Terminal mode uses arw exec and arw output.");
    const spec = Object.values(commands).find(command => command.tool === input.name);
    if (!spec) throw new Error('Unsupported CLI operation');
    const fields = ['remote_upload','remote_download'].includes(String(input.name)) ? ['action', 'path', 'transferId', 'data', 'size', 'confirmDownload'] : spec.fields;
    if (Object.keys(values).some(key => key !== 'workspaceId' && !fields.includes(key))) throw new Error('Unsupported argument for this CLI operation');
    const homePaths = remoteHomePaths(this.backend, signal);
    const files = async (tool: string, args: Record<string, unknown>) =>
      fileOperation(this.backend, tool, await homePaths.fields(args, ['path','sourcePath','targetPath']), signal);
    switch (input.name) {
      case 'current_remote_file':
        return null;
      case 'remote_upload':
      case 'remote_download': {
        if (!this.backend.copy) throw new Error('SFTP copy is unavailable for this workspace');
        const actions=input.name==='remote_upload'?['stat','mkdir','open-write','write','close','cancel']:['stat','open-read','read','close','cancel'];
        if(!actions.includes(text(values.action,'action')))throw new Error('Unsupported transfer action');
        const expanded = await homePaths.fields(values, ['path']);
        const result = await this.backend.copy(expanded, signal, this.controller.signal);
        return expanded !== values && values.action === 'stat' ? {...object(result), path:expanded.path} : result;
      }
      case 'remote_git_pull':
      case 'remote_git_push': {
        const action=input.name==='remote_git_pull'?'pull':'push';
        if(!this.backend.git)throw new Error('Local Git relay is unavailable for this workspace');
        const expanded = await homePaths.fields(values, ['path']);
        return this.backend.git(action,text(expanded.path??'.','path'),signal);
      }
      case 'remote_output': {
        const output = retainedOutputs.get(text(values.outputId, 'outputId'));
        if (!output || output.workspaceId!==workspace.id) throw new Error('Output expired or unavailable in this workspace');
        const stream = text(values.stream, 'stream');
        if (!['stdout', 'stderr'].includes(stream)) throw new Error('stream must be stdout or stderr');
        output.timer.refresh()
        const selected=selectBytes(stream==='stdout'?output.stdout:output.stderr,integer(values.offset,0,0,Number.MAX_SAFE_INTEGER),integer(values.length,65536));
        return {outputId: values.outputId, stream, ...selected, complete:selected.truncated!==true};
      }
      case 'arw_cli_batch': {
        if (!Array.isArray(values.operations) || !values.operations.length || values.operations.length > 50) throw new Error('batch requires 1 to 50 operations');
        // Validate the whole envelope before starting any mutation.
        const operations = values.operations.map(value => {
          const operation = object(value), verb = text(operation.command, 'command');
          const command = Object.hasOwn(commands, verb) ? commands[verb] : undefined;
          if (!command || ['arw_cli_batch', 'list_remote_workspaces', 'remote_upload', 'remote_download', 'remote_git_pull', 'remote_git_push'].includes(command.tool)) throw new Error('Unsupported batch command');
          if (Object.keys(operation).some(key => !['command', 'arguments'].includes(key))) throw new Error('Unsupported batch field');
          const args = object(operation.arguments ?? {});
          if (Object.keys(args).some(key => !command.fields.includes(key))) throw new Error('Unsupported batch argument');
          const requiredStrings: Record<string, string[]> = {
            read:['path'], search:['query'], find:['query'], write:['path','content'], edit:['path'],
            create:['path','type'], delete:['path'], chmod:['path','mode'], move:['sourcePath','targetPath'],
            exec:['command'], output:['outputId','stream'],
          };
          for (const key of requiredStrings[verb] ?? []) text(args[key], key);
          for (const [key, value] of Object.entries(args)) {
            if (['recursive','force','overwrite','allowEmpty','fixedStrings','ignoreCase'].includes(key)) {
              if (typeof value !== 'boolean') throw new Error(`${key} must be boolean`);
            } else if (['offset','length','head','tail','startLine','lineCount','limit','maxBytes'].includes(key)) {
              integer(value, 0, 0, Number.MAX_SAFE_INTEGER);
            } else if (['edits','requests','excludeDirs'].includes(key)) {
              if (!Array.isArray(value)) throw new Error(`${key} must be an array`);
            } else text(value, key);
          }
          const validateRead = (read: Record<string, unknown>) => {
            if (Object.keys(read).some(key => !commands.read.fields.includes(key))) throw new Error('Unsupported read argument');
            text(read.path, 'path');
            const lines = [read.head !== undefined, read.tail !== undefined, read.startLine !== undefined || read.lineCount !== undefined];
            const bytes = read.offset !== undefined || read.length !== undefined;
            if ([...lines, bytes].filter(Boolean).length > 1) throw new Error('Choose byte offsets, head, tail, or line selection');
            integer(read.startLine, 1, 1);
            for (const key of ['head','tail','lineCount']) integer(read[key], 0);
            integer(read.offset, 0, 0, Number.MAX_SAFE_INTEGER);
            integer(read.length, 8192, 4, 65536);
          };
          if (verb === 'read') validateRead(args);
          if (verb === 'read-many') {
            if (!Array.isArray(args.requests) || !args.requests.length || args.requests.length > 50) throw new Error('requests must contain 1 to 50 reads');
            integer(args.maxBytes, 65536, 1);
            for (const request of args.requests) validateRead(object(request));
          }
          if (verb === 'edit') {
            if (!Array.isArray(args.edits) || !args.edits.length || args.edits.length > 100) throw new Error('edits must contain 1 to 100 replacements');
            for (const replacement of args.edits) {
              const edit = object(replacement);
              if (Object.keys(edit).some(key => !['oldText','newText'].includes(key))) throw new Error('Unsupported edit field');
              if (!text(edit.oldText, 'oldText')) throw new Error('oldText must not be empty');
              text(edit.newText, 'newText');
            }
          }
          if (verb === 'write' && !text(args.content, 'content').trim() && args.allowEmpty !== true) throw new Error('Blank writes require allowEmpty');
          if (verb === 'create' || verb === 'create_file' || verb === 'create_dir') {
            if (verb === 'create_file' || verb === 'create_dir') text(args.path, 'path');
          }
          if (verb === 'create') {
            if (args.type !== 'file' && args.type !== 'directory') throw new Error('type must be file or directory');
            if (args.type === 'directory' && args.content !== undefined) throw new Error('Directories cannot have content');
          }
          if (verb === 'chmod' && !/^[0-7]{3}$/.test(text(args.mode, 'mode'))) throw new Error('mode must be three octal digits');
          if (verb === 'output') {
            if (args.stream !== 'stdout' && args.stream !== 'stderr') throw new Error('stream must be stdout or stderr');
            integer(args.length, 65536);
          }
          if (['list','search','find'].includes(verb)) integer(args.limit, verb === 'list' ? 1000 : 100, 1, 1000);
          if (verb === 'list' && args.cursor !== undefined) {
            const cursor = text(args.cursor, 'cursor');
            if (!/^\d+$/.test(cursor)) throw new Error('Invalid cursor');
            integer(Number(cursor), 0);
          }
          if (verb === 'search' || verb === 'find') {
            const mode = verb === 'find' ? 'names' : text(args.mode ?? 'content', 'mode');
            if (!['content','files','count','names'].includes(mode)) throw new Error('Invalid search mode');
            if (Array.isArray(args.excludeDirs)) for (const directory of args.excludeDirs) text(directory, 'excludeDirs entry');
            if (mode !== 'names' && args.fixedStrings !== true) new RegExp(text(args.query, 'query'), args.ignoreCase ? 'i' : '');
          }
          return { name: command.tool, arguments: { ...args, ...(operation.command === 'find' ? {mode: 'names'} : {}), workspaceId: workspace.id } };
        });
        const results: unknown[] = [];
        for (const [index, operation] of operations.entries()) {
          try {
            signal.throwIfAborted();
            const result = await this.invoke(operation, signal);
            const value = object(result);
            const ok = value.status !== 'error' && (value.exitCode === undefined || value.exitCode === 0);
            results.push({index, ok, result});
            if (!ok) break;
          } catch (error) {
            if (error instanceof ActivityAborted) throw error;
            results.push({index, ok: false, result: requestError(error)});
            break;
          }
        }
        const last = results.at(-1) as {index:number;ok:boolean}|undefined;
        return { results, completed: results.length, total: operations.length,
          failedIndex: last?.ok === false ? last.index : null, notRun: operations.length - results.length };
      }
      case 'remote_read':
      case 'remote_list':
      case 'remote_list_many': {
        const reading = input.name === 'remote_read';
        const tool = reading ? 'remote_read' : 'remote_list';
        if (values.requests === undefined && input.name !== 'remote_list_many') return files(tool, values);
        if (Object.keys(values).some(key => !['workspaceId','requests'].includes(key))) throw new Error('Pass batch arguments inside requests');
        if (!Array.isArray(values.requests) || values.requests.length < 1 || values.requests.length > 16) throw new Error('requests must contain 1 to 16 items');
        const allowed = (reading ? commands.read : commands.list).fields.filter(key => key !== 'requests');
        const requests = values.requests.map(request => {
          const item = object(request);
          if (Object.keys(item).some(key => !allowed.includes(key))) throw new Error('Unsupported request field');
          const path = text(item.path,'path');
          if (!path) throw new Error('Request path must not be empty');
          if (reading) {
            if ([item.head !== undefined,item.tail !== undefined,item.startLine !== undefined || item.lineCount !== undefined,item.offset !== undefined || item.length !== undefined].filter(Boolean).length > 1) throw new Error('Choose one read selection');
            for (const key of ['head','tail','lineCount','offset']) integer(item[key],0);
            integer(item.startLine,1,1);
            const length = integer(item.length,8192,4,65536);
            return {args:{...item,path},path,budget:length};
          }
          const limit = integer(item.limit,100,1,10000);
          const cursor = item.cursor == null ? undefined : text(item.cursor,'cursor');
          if (cursor && cursor.length > 2048) throw new Error('Invalid cursor');
          return {args:{path,limit,cursor:cursor || undefined},path,budget:limit};
        });
        const completed = await Promise.all(requests.map(async item => {
          try {
            const value = object(await files(tool,item.args));
            const count = reading ? Buffer.byteLength(text(value.content,'content')) : (value.entries as unknown[]).length;
            if (count > item.budget) throw new Error(reading ? 'Read exceeded the requested byte budget' : 'Directory exceeded its entry limit');
            return {count,result:{...value,path:item.path,status:'ok'}};
          } catch (error) {
            return {count:0,result:{...requestError(error),path:item.path}};
          }
        }));
        return {results:completed.map(item => item.result),[reading ? 'contentBytes' : 'returnedEntries']:completed.reduce((sum,item) => sum+item.count,0)};
      }
      case 'remote_read_many': {
        if (!Array.isArray(values.requests) || !values.requests.length || values.requests.length > 50) throw new Error('requests must contain 1 to 50 reads');
        let remaining = integer(values.maxBytes, 65536, 1);
        const results: unknown[] = [];
        for (const request of values.requests) {
          signal.throwIfAborted();
          const args = object(request);
          if (Object.keys(args).some(key => !commands.read.fields.includes(key))) throw new Error('Unsupported read argument');
          const result = object(await files('remote_read', args));
          const content = text(result.content, 'content');
          const bytes = Buffer.byteLength(content);
          if (bytes > remaining) { results.push({path: args.path, skipped: true, reason: 'maxBytes exceeded'}); break; }
          const file={...result}
          delete file.hash
          results.push(file); remaining -= bytes;
        }
        const complete=results.length===values.requests.length&&!results.some(value=>object(value).skipped||object(value).truncated===true);
        const truncated=!complete;
        const fullFiles=complete&&results.every(value=>object(value).fullFile===true);
        return {results, truncated, complete, fullFiles};
      }
      case 'run_remote_command': {
        let command = text(values.command, 'command');
        try {
          assertCommandAllowed(command, workspace.root);
        } catch (error) {
          if (!(error instanceof CommandPolicyError) || !/outside-workspace/.test(error.message)) throw error;
          const expanded = await homePaths.command(command);
          if (expanded === command) throw error;
          assertCommandAllowed(expanded, workspace.root);
          command = expanded;
        }
        await this.backend.validateCommand?.(command, signal);
        signal.throwIfAborted();
        const result = object(await this.backend.run(command, signal, {maxBytes: 8 * 1024 * 1024, interruptible:true}));
        signal.throwIfAborted();
        const captureTruncated=result.truncated===true;
        const completionKnown=typeof result.exitCode==='number';
        if (Buffer.byteLength(String(result.stdout ?? '')) + Buffer.byteLength(String(result.stderr ?? '')) <= 65536) {
          return {...result,captureTruncated,hasMore:false,completionKnown,truncated:captureTruncated,complete:!captureTruncated&&completionKnown};
        }
        const outputId = randomUUID();
        const out=Buffer.from(String(result.stdout??'')),err=Buffer.from(String(result.stderr??''))
        retainOutput(outputId,workspace.id,out,err)
        const stdout=selectBytes(out,0,32768),stderr=selectBytes(err,0,32768)
        return {...result, stdout: stdout.content, stderr: stderr.content, captureTruncated, hasMore:true, completionKnown, truncated:true, complete:false, outputId,
          nextOffsets: {stdout: stdout.nextOffset, stderr: stderr.nextOffset}};
      }
      default: return files(String(input.name), values);
    }
  }

  stop(): Promise<void> {
    return this.stopping??=(this.shutdown().finally(()=>{this.stopping=undefined}));
  }

  private async shutdown(): Promise<void> {
    await this.starting?.catch(()=>undefined);
    this.controller.abort();
    agentActivity.releaseOwner(this.activityOwner)
    const server = this.server;
    this.server = undefined;
    this.endpoint = undefined;
    server?.closeAllConnections();
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    const directory=this.socketDirectory;this.socketDirectory=undefined;
    if(directory)await rm(directory,{recursive:true,force:true});
  }
}

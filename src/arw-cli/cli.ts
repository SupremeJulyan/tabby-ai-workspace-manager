#!/usr/bin/env node
import { lstat, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { assertArwTextSize } from './text-limit';
import { parseArgs } from 'node:util';
import { readWorkspaceCatalog } from './workspace-catalog';
import { describeNetworkError } from './network-error';
import { ipcFetch, parseIpcConnection } from './ipc-client';
import { transfer } from './transfers';
import { framedRequest } from './framed-request';
import { commands } from './commands';
import { cliOptions, isCliVerb, publicHelp, publicCommandHelp } from './cli-interface';
import { bindingRoot, readWorkspaceBinding } from './workspace-binding';
import { failure, guideResult, RequestFailure } from './recovery';

declare const ARW_CLI_VERSION: string;

function compact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compact);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key, item]) => !(key === 'status' && item === 'ok')).map(([key, item]) => [key, compact(item)]));
}

async function main(): Promise<void> {
  const stringOptions = ['id', 'json', 'json-file', 'config', 'file', 'content', 'path', 'query', 'name', 'output-id', 'stream', 'type', 'mode', 'limit', 'cursor', 'offset', 'length', 'head', 'tail', 'start-line', 'line-count', 'source-path', 'target-path'];
  const { values: parsedValues, positionals, tokens } = parseArgs({ args:process.argv.slice(2), allowPositionals: true, tokens:true, strict:true, options: {
    ...Object.fromEntries(stringOptions.map(key => [key, { type: 'string' as const }])),
    version: { type: 'boolean', short: 'V' }, compact: { type: 'boolean' }, raw: { type: 'boolean' }, verbose: { type: 'boolean' },
    'allow-empty': {type:'boolean'}, append: {type:'boolean'}, overwrite: {type:'boolean'}, recursive: { type: 'boolean', short: 'r' }, force: { type: 'boolean', short: 'f' }, help: { type: 'boolean', short: 'h' },
  } });
  const seenOptions=new Set<string>();
  for(const token of tokens){
    if(token.kind!=='option')continue;
    if(seenOptions.has(token.name))throw new Error(`Duplicate option: --${token.name}`);
    seenOptions.add(token.name);
  }
  const values: Record<string, string | boolean | undefined> = parsedValues;
  if (values.version) { console.log(`arw ${ARW_CLI_VERSION}`); return; }
  if (values.help || !positionals.length) { console.log(positionals.length ? publicCommandHelp(positionals[0]) : publicHelp); return; }
  const [verb, ...positional] = positionals;
  if (!isCliVerb(verb)) throw new Error('Unsupported command; use --help');
  const spec = commands[verb];
  for(const key of Object.keys(values)) {
    if(!['id','config','compact','verbose'].includes(key)&&!cliOptions[verb].includes(key)) throw new Error(`Unsupported option for ${verb}: --${key}`);
  }
  if(values.raw&&verb!=='exec')throw new Error('--raw is only valid for exec');
  if (values.append && values.overwrite) throw new Error('Choose --append or --overwrite');
  if (values.id==='') throw new Error('--id requires a nonempty ID');
  if (verb==='workspaces'&&values.id!==undefined) throw new Error('workspaces does not accept --id');
  const explicitConfig = values.config ?? process.env.ARW_CONFIG;
  if (explicitConfig === '') throw new Error('Connection config path must not be empty');
  const defaultConfig = join(dirname(process.argv[1]), '.arw-connection.json');
  const framedConfig = explicitConfig === undefined
    ? await lstat(defaultConfig).then(() => defaultConfig, (error: NodeJS.ErrnoException) => {
      if(error.code !== 'ENOENT') throw error;
      return undefined;
    }) : String(explicitConfig);
  const binding=framedConfig===undefined?readWorkspaceBinding(process.cwd()):undefined;
  const terminalId=process.env.ARW_SESSION_WORKSPACE_ID;
  if(framedConfig===undefined&&!binding&&!values.id&&terminalId?.startsWith('terminal:')&&(verb==='exec'||verb==='output'))values.id=terminalId;
  if(framedConfig===undefined&&!binding&&!values.id&&process.env.ARW_TERMINAL_ROUTE&&process.env.ARW_WORKSPACE_KIND==='local'&&(verb==='exec'||verb==='output')){
    const catalog=await readWorkspaceCatalog();
    values.id=catalog.workspaces.find(entry=>entry.workspaceId.startsWith('terminal:')&&entry.terminalRoute===process.env.ARW_TERMINAL_ROUTE)?.workspaceId;
  }
  const boundWorkspace=verb!=='workspaces'&&!values.id&&Boolean(binding);
  if(boundWorkspace)values.id=binding!.workspaceId;
  if (verb !== 'workspaces' && framedConfig===undefined && !values.id) throw new Error('--id is required: the current directory has no .awm/workspace.json binding; select a workspace from arw workspaces');
  if (values.file==='-' || values['json-file']==='-') throw new Error('Pass a local file path instead of -');
  const jsonInput=values.json===undefined?undefined:String(values.json);
  const jsonFileInput=values['json-file']===undefined?undefined:String(values['json-file']);
  if(jsonInput!==undefined&&jsonFileInput!==undefined)throw new Error('Use either --json or --json-file, not both');
  const payload=jsonInput??(jsonFileInput===undefined?undefined:await readFile(jsonFileInput,'utf8'));
  let args: Record<string, unknown> = payload===undefined?{}:JSON.parse(payload);
  if(payload!==undefined&&['list','read'].includes(verb)){
    if(!Array.isArray(args))throw new Error(`${verb} JSON must be an array of requests`);
    args={requests:args};
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('--json must be a JSON object');
  const assign = (key: string, value: unknown) => {
    if (!spec.fields.includes(key)) throw new Error(`Unsupported argument for ${verb}: ${key}`);
    if (Object.hasOwn(args, key)) throw new Error(`Duplicate argument: ${key}`);
    args[key] = value;
  };
  const jsonFields = verb==='find-text' ? spec.fields.filter(key=>key!=='limit') : spec.fields;
  for (const key of Object.keys(args)) if (!jsonFields.includes(key)) throw new Error(`Unsupported input field: ${key}`);
  if(framedConfig!==undefined&&verb==='upload'&&positional.length===1)assign('remotePath',positional.shift());
  if(framedConfig===undefined&&['upload','download'].includes(verb)&&positional.length===1){
    if(!binding||binding.workspaceId!==values.id)throw new Error('Pass a local path when not in the selected workspace placeholder');
    if(verb==='upload')positional.unshift(process.cwd());
    else positional.push(process.cwd());
  }
  if(verb==='write'&&values.path!==undefined){
    if(positional.length!==1)throw new Error('Pass exactly one text argument');
    assign('content',positional.shift());
  }
  positional.forEach((value,index)=>{const key=spec.positional?.[index];if(!key)throw new Error('Too many arguments');assign(key,value)});
  for(const key of stringOptions.filter(key=>!['id','workspace','input','json','json-file','config','file'].includes(key))){
    if(values[key]===undefined)continue;
    const numeric=['limit','offset','length','head','tail','start-line','line-count'].includes(key);
    if(numeric&&(!/^\d+$/.test(String(values[key]))||!Number.isSafeInteger(Number(values[key]))))throw new Error(`Invalid --${key}`);
    if(key==='name'&&verb==='find-name'){assign('query',values[key]);args.mode='names'}
    else assign(key.replace(/-([a-z])/g,(_,letter:string)=>letter.toUpperCase()),numeric?Number(values[key]):values[key]);
  }
  if(values.file!==undefined)assign('command',await readFile(String(values.file),'utf8'));
  if(values.recursive)assign('recursive',true);
  if(values.force)assign('force',true);
  if(verb==='write'&&(values.append||values.overwrite))assign('append',Boolean(values.append));
  if(typeof args.content==='string')assertArwTextSize(Buffer.byteLength(args.content));
  if(values['allow-empty']!==undefined)assign('allowEmpty',values['allow-empty']);
  if(verb==='exec'&&(typeof args.command!=='string'||!args.command.trim()))throw new Error('arw exec requires a command string');
  if (verb === 'find-name') args.mode = 'names';
  if (verb === 'find-text' && args.mode !== undefined && !['content','files','count'].includes(String(args.mode))) throw new Error('--mode must be content, files, or count');
  if (framedConfig!==undefined) {
    if (verb==='upload') {
      if (!args.remotePath) throw new Error('Remote upload directory is required');
      args={remoteDirectory:args.remotePath,...(typeof args.localPath==='string' ? {localPaths:[resolve(args.localPath)]} : {})};
    }
    if (verb==='download') {
      if (!args.remotePath) throw new Error('Remote download path is required');
      if(typeof args.localPath==='string')args.localPath=resolve(args.localPath);
    }
    const {result,failed}=await framedRequest(framedConfig,process.cwd(),values.id as string|undefined,spec.tool,args);
    // Keep opaque framed protocol replies intact for existing consumers.
    if (failed && result?.code && !result.message && !result.hint)
      console.error(JSON.stringify(failure(String(result.code), String(result.code))));
    else guideResult(result);
    if (values.raw && result && result.status!=='error' && !result.code) {
      process.stdout.write(String(result.stdout ?? ''));
      process.stderr.write(String(result.stderr ?? ''));
      if(result.truncated)process.stderr.write('\n'+JSON.stringify({arwOutput:result})+'\n');
    } else console.log(JSON.stringify(values.compact ? compact(result) : result));
    const exitCode=result?.exitCode;
    process.exitCode=verb==='exec'&&typeof exitCode==='number'&&Number.isInteger(exitCode)&&exitCode>=0&&exitCode<=255 ? exitCode : Number(failed);
    return;
  }
  if (verb !== 'workspaces') args.workspaceId = values.id;
  const catalog=await readWorkspaceCatalog(binding?.catalogPath);
  if(verb==='workspaces'){
    const workspaces=catalog.workspaces.filter(entry=>entry.status==='forwarded'&&entry.configPath)
      .map(({status:_status,configPath:_configPath,terminalRoute:_route,...entry})=>entry);
    console.log(JSON.stringify({workspaces}));return;
  }
  let workspace=catalog.workspaces.find(entry=>entry.workspaceId===values.id);
  if(boundWorkspace&&binding!.targetOnly){
    const candidates=catalog.workspaces.filter(entry=>entry.status==='forwarded'&&entry.configPath
      &&!entry.workspaceId.startsWith('terminal:')&&bindingRoot(entry.workspaceRoot)===bindingRoot(binding!.remoteRoot)
      &&entry.host===binding!.host&&(entry.port??22)===binding!.port&&(entry.user??'')===binding!.user);
    workspace=candidates.find(entry=>entry.workspaceId===process.env.ARW_SESSION_WORKSPACE_ID)
      ??candidates.find(entry=>entry.workspaceId===binding!.workspaceId)
      ??(candidates.length===1?candidates[0]:undefined);
    if(!workspace&&candidates.length>1)throw new Error('Multiple sessions match the bound workspace; select one with --id');
    if(workspace){values.id=workspace.workspaceId;args.workspaceId=workspace.workspaceId;}
  }
  if(boundWorkspace){
    if(!workspace)throw new Error('Bound workspace is unavailable; reconnect it in Tabby or reopen this AI terminal');
    if(bindingRoot(workspace.workspaceRoot)!==bindingRoot(binding!.remoteRoot)||workspace.host!==binding!.host
      ||(workspace.port??22)!==binding!.port||(workspace.user??'')!==binding!.user)
      throw new Error('Bound workspace identity has changed; reopen this AI terminal');
  }
  if(!workspace&&boundWorkspace&&binding?.targetOnly){
    const candidates=catalog.workspaces.filter(entry=>entry.status==='forwarded'&&entry.configPath&&bindingRoot(entry.workspaceRoot)===bindingRoot(binding.remoteRoot)&&entry.host===binding.host&&(entry.port??22)===binding.port&&(entry.user??'')===binding.user);
    if(candidates.length===1){workspace=candidates[0];values.id=workspace.workspaceId;args.workspaceId=workspace.workspaceId;}
    else if(candidates.length>1)throw new Error('Expired workspace ID matches multiple active workspaces; pass --id explicitly');
  }
  if(!workspace)throw new Error('Workspace is unavailable; run arw workspaces again');
  if(!workspace.configPath||workspace.status!=='forwarded')throw new Error('Workspace is not connected; open its terminal connection in Tabby');
  const configPath=workspace.configPath;
  const config = parseIpcConnection(JSON.parse(await readFile(configPath, 'utf8')));
  const invoke = async (name: string, arguments_: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const response = await ipcFetch(config, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, arguments: {...arguments_, workspaceId: values.id} }), signal: AbortSignal.timeout(600_000) })
      .catch((error: unknown) => { throw new Error(describeNetworkError(error)); });
    const envelope = await response.json() as { result?: Record<string, unknown> | null; error?: string };
    if (!response.ok || !Object.hasOwn(envelope, 'result')) throw new Error(envelope.error ?? `CLI HTTP ${response.status}`);
    if (envelope.result === null) return null as unknown as Record<string, unknown>;
    if (!envelope.result) throw new Error(envelope.error ?? `CLI HTTP ${response.status}`);
    if (envelope.result.status === 'error' || envelope.result.code) {
      guideResult(envelope.result);
      throw new RequestFailure(envelope.result);
    }
    return envelope.result;
  };
  let result = ['upload','download'].includes(verb) ? await transfer(verb as 'upload'|'download', {...args,recursive:true,directoryDestination:true}, invoke) : await invoke(spec.tool, args);
  if(verb==='current-file'&&result===null){console.log('null');return;}
  if (['find-name','find-text'].includes(verb) && Array.isArray(result.results) && !result.results.length && result.complete===true) result={...result,status:'no_matches'};
  if (verb === 'exec' && values.raw) {
    if (result.truncated || result.completionKnown === false) process.stderr.write(JSON.stringify({outputId: result.outputId, nextOffsets: result.nextOffsets, truncated: result.truncated, captureTruncated: result.captureTruncated, hasMore: result.hasMore, completionKnown: result.completionKnown}) + '\n');
    process.stdout.write(String(result.stdout ?? '')); process.stderr.write(String(result.stderr ?? ''));
    process.exitCode=typeof result.exitCode==='number'&&result.exitCode>=0&&result.exitCode<=255?result.exitCode:1;
  } else {
    guideResult(result);
    console.log(JSON.stringify(values.compact ? compact(result) : result));
    if (verb === 'exec') process.exitCode = typeof result.exitCode==='number'&&result.exitCode>=0&&result.exitCode<=255?result.exitCode:1;
    if (result.status === 'no_matches') process.exitCode = 1;
    if (Array.isArray(result.results) && result.results.some((entry: any) => entry.ok === false || entry.status === 'error')) process.exitCode = 1;
  }
}
main().catch(error => {
  const result = error instanceof RequestFailure ? error.result
    : failure(error instanceof Error ? error.message : String(error));
  console.error(JSON.stringify(result));
  process.exitCode = result.code === 'ARW_ABORTED' ? 130 : 1;
});

// Public command line only. The forwarding protocol has its own operation registry.
const syntax = {
  workspaces: '',
  'current-file': '',
  list: '[PATH] [--path PATH] [--limit N] [--cursor CURSOR]',
  read: 'PATH [--offset N] [--length N] [--head N | --tail N | --start-line N [--line-count N]]',
  'find-text': 'QUERY [PATH] [--mode content|files|count]',
  'find-name': 'GLOB [PATH]',
  edit: '[PATH] (--json JSON | --json-file FILE)',
  write: 'PATH TEXT [--allow-empty] [--append | --overwrite]',
  create_file: 'PATH',
  create_dir: 'PATH',
  create: 'PATH file|directory [--content TEXT]',
  delete: 'PATH [-r | --recursive] [-f | --force]',
  chmod: 'PATH MODE',
  move: 'SOURCE TARGET',
  upload: '[LOCAL_PATH] REMOTE_DIRECTORY',
  download: 'REMOTE_PATH [LOCAL_DIRECTORY]',
  output: 'OUTPUT_ID stdout|stderr [--offset N] [--length N]',
  exec: '(COMMAND | --file SCRIPT) [--raw]',
} as const;
export type CliVerb = keyof typeof syntax;
export const isCliVerb = (verb: string): verb is CliVerb => Object.hasOwn(syntax, verb);
const json = ['json','json-file'];
export const cliOptions: Record<CliVerb, readonly string[]> = {
  workspaces: [], 'current-file': [], list: ['path','limit','cursor',...json],
  read: ['offset','length','head','tail','start-line','line-count',...json],
  'find-text': ['query','path','mode',...json], 'find-name': ['name','path'],
  edit: ['path',...json], write: ['path','allow-empty','append','overwrite'],
  create_file: [], create_dir: [], create: ['path','type','content'], delete: ['path','recursive','force'], chmod: ['path','mode'],
  move: ['source-path','target-path'], upload: [], download: [],
  output: ['output-id','stream','offset','length'], exec: ['file','raw'],
};
const details: Partial<Record<CliVerb,string>> = {
  list: 'For multiple directories, pass 1–16 {path, limit?, cursor?} objects with --json JSON or --json-file FILE. Continue with nextCursor. An omitted single path lists the workspace root.',
  read: 'For multiple files, pass 1–16 path and selection objects with --json JSON or --json-file FILE. Continue byte reads with nextOffset.',
  'find-text': 'Text patterns are newline-separated. Use --json or --json-file for fixedStrings, ignoreCase, contextLines, include and excludeDirs.',
  'find-name': 'Matches file basenames. Named options: --name GLOB --path PATH.',
  edit: 'Use {"edits":[{"oldText":"old","newText":"new"}]}. Each oldText must match exactly once.',
  write: 'Replaces the entire file by default. --append adds text without a newline. Put option-like text after --.',
  create_file: 'Creates an empty file and any missing parent directories.',
  create_dir: 'Creates a directory and any missing parent directories.',
  delete: 'Use -f or --force to skip backup creation. Combine with -r to delete non-empty directories.',
  move: 'An existing target directory receives the source under its original name. The final destination must not exist.',
  output: 'Continue a retained stream with nextOffset without rerunning the command.',
  exec: 'Returns JSON by default. --raw prints captured stdout and stderr. Use a local script file for multiline commands.',
};
export const publicHelp = `Usage: arw COMMAND [arguments] [options]

Workspace: workspaces, current-file
Read:      list, read, find-text, find-name, output
Write:     edit, write, create_file, create_dir, delete, chmod, move, upload, download
Execute:   exec

Run arw COMMAND --help for syntax. Options: --id ID, --config FILE, --compact, --verbose, --version.
Connection selection: --config FILE, then ARW_CONFIG, then .arw-connection.json beside the CLI.
If none is set or present, use the Tabby workspace catalog.
`;
export function publicCommandHelp(verb: string): string {
  if (!isCliVerb(verb)) throw new Error('Unsupported command; use --help');
  return [`Usage: arw ${verb}${syntax[verb] ? ' '+syntax[verb] : ''}${verb==='workspaces' ? '' : ' [--id ID]'}`,details[verb]].filter(Boolean).join('\n');
}

import { lstatSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { arwCommandName } from './command-name'

// Historical templates are retained only to identify plugin-owned files for cleanup.
const boundCliGuidance = `# ARW remote workspace

This local directory is a placeholder, not a project copy or mount. Read .awm/workspace.json locally for metadata; use arw for all remote project files, Git, builds, tests and commands. Do not create or edit project files in the placeholder.

This AI terminal is bound to its workspace. Run arw commands directly without --id; the binding remains fixed when the sidebar switches workspaces. If disconnected or unavailable, reconnect it in Tabby or reopen this AI terminal; never choose another target automatically. Only use arw workspaces and an explicit --id ID when intentionally operating on another workspace.

Before working, discover and read applicable remote project instructions, including AGENTS.md at the project root and along the directories containing files you will change. They are not automatically loaded here.

Run arw --help for the command index and arw COMMAND --help for syntax, path rules, limits and examples. Inspect incomplete results before drawing conclusions. Use arw output to continue stored command output instead of rerunning the command.

Use positional arguments and options for common values (for example, arw read README.md --head 40). Pass JSON with --input for complex values. Use --file FILE or --file - for long content.

Keep mutations inside workspaceRoot. Do not bypass POLICY_DENIED or expose connection URLs, tokens or credentials.
`;

/** Upgrade only byte-for-byte plugin-generated instructions; preserve user edits. */
export function legacyCliGuidance(terminalOnly:boolean):string {
    const current=terminalOnly?boundTerminalCliGuidance:boundCliGuidance
    return current.replace(/^This AI terminal is bound[^\n]+/m,terminalOnly
        ?'Run arw workspaces and verify the exact workspaceId from the metadata is forwarded. Use --id ID for each operation. If unavailable, reopen the AI terminal in terminal mode; never substitute another workspace with the same path.'
        :'Run arw workspaces and match host, port, user and workspaceRoot against the metadata (remoteRoot). Use --id ID for every operation on that forwarded workspace. Ask the user if ambiguous; if unavailable, have it reconnected in Tabby. Never switch targets implicitly.')
}

const boundTerminalCliGuidance = `# ARW terminal mode

This local directory is a placeholder, not a project copy or mount. Read .awm/workspace.json locally for metadata; do not create or edit project files here.

This AI terminal is bound to the exact terminal-mode session. Run arw commands without --id. If unavailable, reopen the AI terminal in terminal mode; never substitute another workspace or terminal with the same path. An explicit --id ID is only for intentionally targeting another workspace.

Use arw exec for all project operations in the existing terminal, and arw output for stored output. Keep operations inside remoteRoot from the metadata. The terminal must be at a shell prompt; if its directory changes, resynchronize it in Tabby and reopen the AI terminal.

Pass the shell command as one quoted argument to arw exec, or provide it through stdin.

Before working, discover and read applicable remote project instructions, including AGENTS.md at the project root and along the directories containing files you will change. They are not automatically loaded here.

Run arw --help for the command index and arw COMMAND --help for syntax, terminal behavior, limits and examples. Inspect incomplete results and continue stored output instead of rerunning commands. Do not bypass POLICY_DENIED or expose connection URLs, tokens or credentials.
`;

export const cliGuidance = `# ARW remote workspace

Use the arw-cli skill for remote operations. This local directory is a placeholder, not a project copy or mount; do not write project files here. Identity metadata is available in .awm/workspace.json when needed.

This AI terminal is already bound: run arw without --id. Sidebar switches do not change the target. If unavailable, reconnect or reopen it; never choose another workspace automatically. Use arw workspaces and --id ID only for intentional cross-workspace operations or older unbound terminals.

Use positional arguments and options for common values (for example, arw read README.md --head 40). Use --json or --json-file for batch list/read, find-text filters, or edit replacements.

Read applicable remote project instructions, including AGENTS.md, before changes. Use known commands directly; consult arw COMMAND --help only for unfamiliar syntax or usage errors. Do not bypass POLICY_DENIED.

Use dedicated arw file commands for project contents: list/read/find-text/find-name to inspect files, and write/edit/create_file/create_dir/delete/move/chmod to change them. Reserve arw exec for shell tasks such as builds, tests, Git and process diagnostics. Never use exec for project file operations such as cat, grep, sed, tee, cp, mv, rm, touch, redirection, heredocs or scripts.

`;

export const terminalCliGuidance = `# ARW terminal mode

Use the arw-cli skill. This local directory is a placeholder, not project files. The terminal must be at a shell prompt.

Omit --id for this bound terminal. If unavailable, reopen the AI terminal in terminal mode; never substitute another session. Read applicable remote project instructions before changes. Use known commands directly; consult arw COMMAND --help only for unfamiliar syntax or usage errors. Do not bypass POLICY_DENIED.
`;

const previousTerminalCliGuidance=terminalCliGuidance.replace("Use the arw-cli skill. This local directory is a placeholder, not project files. The terminal must be at a shell prompt.","Use the arw-cli skill. This local directory is a placeholder, not project files. Use arw exec only for shell tasks such as builds, tests, Git and process diagnostics, and arw output to continue stored output. Never use exec for project file operations such as cat, grep, sed, tee, cp, mv, rm, touch, redirection, heredocs or scripts. Use native file tools when available; if they cannot access the bound workspace, ask the user to open the regular remote workspace mode. The terminal must be at a shell prompt.")

const previousExplicitTerminalCliGuidance=terminalCliGuidance.replace("Use the arw-cli skill. This local directory is a placeholder, not project files. The terminal must be at a shell prompt.","Use arw exec for all project operations in the existing terminal, including reading, creating, editing, moving and deleting files. For example, create an empty test file with arw exec -- 'touch test'. Use arw output to continue stored output. This local directory is a placeholder, not project files. The terminal must be at a shell prompt.")

export function isGeneratedCliGuidance(content:string):boolean {
    if([cliGuidance,terminalCliGuidance,previousTerminalCliGuidance,previousExplicitTerminalCliGuidance,boundCliGuidance,boundTerminalCliGuidance,legacyCliGuidance(false),legacyCliGuidance(true)].includes(content))return true
    const rootMatch=/^Remote project root: ("(?:[^"\\]|\\.)*")\./m.exec(content)
    if(rootMatch){
        try{
            const remoteRoot=JSON.parse(rootMatch[1])
            if(['win32','darwin','linux'].some(platform=>[true,false].some(requirePath=>placeholderGuidance(remoteRoot,platform as NodeJS.Platform,requirePath)===content)))return true
        }catch{}
    }
    // Exact original templates from f2b267b^, including their trailing newline.
    return ['2f54fe7663982bb6db613e1ff56dafba4f910613a07d52a411dcd45576c28795',
        '0b82b1f8025aa064934fc27dc24092da8eb5c68bdf66e7af0670f11d54112bf1']
        .includes(createHash('sha256').update(content).digest('hex'))
}

/** Remove only exact generated templates, never user edits, links or project instructions. */
export function removeGeneratedAgentGuidance(placeholder:string):boolean {
    const file=join(placeholder,'AGENTS.md')
    try{
        if(!lstatSync(file).isFile()||!isGeneratedCliGuidance(readFileSync(file,'utf8')))return false
        unlinkSync(file)
        return true
    }catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return false;throw error}
}

/** Historical generated notes are retained only for exact-match migration. */
function previousPlaceholderGuidance(remoteRoot:string):string {
    return `# ARW workspace\n\nThis local directory is only an AI startup placeholder, not a project copy or mount.\nRemote project root: ${JSON.stringify(remoteRoot)}. The workspace identity and binding are in the ARW_WORKSPACE_* environment variables.\nUse arw for remote project files and commands; see the arw-cli skill for usage. Read the remote project's applicable instructions before changes.\n`
}

function skillPlaceholderGuidance(remoteRoot:string):string {
    return `# ARW workspace\n\nThis local directory is only an AI startup placeholder, not a project copy or mount.\nRemote project root: ${JSON.stringify(remoteRoot)}. The workspace binding is in .awm/workspace.json.\nUse this directory as the local working directory when running arw; remote paths are command arguments. arw does not use inherited ARW_WORKSPACE_* variables or search parent directories for a binding.\nUse arw for remote project files and commands; see the arw-cli skill for usage. Read the remote project's applicable instructions before changes.\n`
}

function previousCurrentPlaceholderGuidance(remoteRoot:string):string {
    return [
        '# ARW workspace','',
        'This local directory is only an AI startup placeholder, not a project copy or mount.',
        `Remote project root: ${JSON.stringify(remoteRoot)}.`,
        'arw reads .awm/workspace.json in its local working directory. Run arw with this placeholder as the local workdir; pass remote paths as arguments. Parent directories and inherited ARW_WORKSPACE_* variables are not used for binding.',
        'Omit --id for this bound workspace. If unavailable, reconnect it in Tabby; never switch targets automatically. In an unbound terminal, ask the user to identify the target, list forwarded choices with arw workspaces, and use --id ID. An explicit --id also overrides the binding.','',
        'Common commands:',
        '```sh',
        'arw list src','arw read AGENTS.md','arw read src/main.ts --head 80','arw search TODO src',
        "arw find '*.ts' src",'arw exec "git status --short"','arw exec "npm test"',
        "arw write notes.txt --content 'text'",'arw write notes.txt --file ./local-text.txt',
        'arw edit notes.txt --input JSON','arw upload ./local-file.txt remote-file.txt',
        'arw download -r remote-folder ./local-folder','arw git-pull','arw git-push subproject',
        '```','',
        'Remote relative paths start at the workspace root; local transfer paths start at the local workdir. Read applicable remote project instructions before changes. Keep mutations inside the remote root.',
        'Use known commands directly. Only consult arw COMMAND --help for unfamiliar syntax or usage errors; do not routinely query the help index or enumerate workspaces first.',
        'Reads/searches and exec return JSON; exec --raw prints output and propagates exit status. For multiline/complexly quoted commands, use arw exec --file SCRIPT (UTF-8, LF recommended) to avoid local shell quoting differences. Shell syntax is interpreted remotely. Honor truncation and continuation fields. Continue stored output with arw output OUTPUT_ID stdout --offset OFFSET instead of rerunning a mutation. Inspect state before retrying interrupted mutations. Do not bypass POLICY_DENIED.',
        'Terminal-mode bindings support only arw exec and arw output, running in the existing terminal at a shell prompt.','',
    ].join('\n')
}

function previousAuthorizationPlaceholderGuidance(remoteRoot:string):string {
    return [
        '# ARW workspace','',
        'This local directory is only an AI startup placeholder, not a project copy or mount.',
        `Remote project root: ${JSON.stringify(remoteRoot)}.`,
        'arw reads .awm/workspace.json in its local working directory. Run arw with this placeholder as the local workdir; pass remote paths as arguments. Parent directories and inherited ARW_WORKSPACE_* variables are not used for binding.',
        'Omit --id for this bound workspace. If unavailable, reconnect it in Tabby; never switch targets automatically. In an unbound terminal, ask the user to identify the target, list forwarded choices with arw workspaces, and use --id ID. An explicit --id also overrides the binding.','',
        'Common commands:',
        '```sh',
        'arw list src','arw read AGENTS.md','arw read src/main.ts --head 80','arw search TODO src',
        "arw find '*.ts' src",'arw exec "git status --short"','arw exec "npm test"',
        "arw write notes.txt --content 'text'",'arw write notes.txt --file ./local-text.txt',
        'arw edit notes.txt --input JSON','arw upload ./local-file.txt remote-file.txt',
        'arw download -r remote-folder ./local-folder','arw git-pull','arw git-push subproject',
        '```','',
        'Remote relative paths start at the workspace root; local transfer paths start at the local workdir. Read applicable remote project instructions before changes. Keep mutations inside the remote root.',
        'Use known commands directly. Only consult arw COMMAND --help for unfamiliar syntax or usage errors; do not routinely query the help index or enumerate workspaces first.',
        'Reads/searches and exec return JSON; exec --raw prints output and propagates exit status. For multiline/complexly quoted commands, use arw exec --file SCRIPT (UTF-8, LF recommended) to avoid local shell quoting differences. Shell syntax is interpreted remotely. Honor truncation and continuation fields. Continue stored output with arw output OUTPUT_ID stdout --offset OFFSET instead of rerunning a mutation. Inspect state before retrying interrupted mutations. Do not bypass POLICY_DENIED.',
        'Terminal-mode bindings support only arw exec and arw output, running in the existing terminal at a shell prompt.','',
    ].join('\n')
}

/** Cross-workspace access requires user authorization and an explicit target on every command. */
function previousWritePlaceholderGuidance(remoteRoot:string):string {
    return previousAuthorizationPlaceholderGuidance(remoteRoot).replace(
        'Omit --id for this bound workspace. If unavailable, reconnect it in Tabby; never switch targets automatically. In an unbound terminal, ask the user to identify the target, list forwarded choices with arw workspaces, and use --id ID. An explicit --id also overrides the binding.',
        'Omit --id for this bound workspace. Sidebar switches do not change the binding. Cross-workspace operations are allowed after user authorization: explain the target workspace and intended operations, ask the user for permission unless their existing instructions already authorize that target and scope, and wait for approval before accessing it. Use arw workspaces to identify the exact target by host, port, user and workspaceRoot; ask if ambiguous. After approval, pass an explicit --id ID on every command for that workspace. This overrides only that command and does not rebind this terminal. Stay within the approved scope and read the target project instructions before changes. If the bound workspace is unavailable, do not substitute another automatically: reconnect it in Tabby or request authorization for another target. In an unbound terminal, ask the user to identify and authorize the target, then use its explicit --id ID.'
    )
}

export function placeholderGuidance(remoteRoot:string,platform:NodeJS.Platform=process.platform,requirePathCommand=true):string {
    const command=arwCommandName(platform)
    const guidance=previousWritePlaceholderGuidance(remoteRoot)
        .replace("printf '%s' 'git status --short' | arw exec", 'arw exec "git status --short"')
        .replace("printf '%s' 'npm test' | arw exec", 'arw exec "npm test"')
        .replace("arw exec -- 'git status --short'", 'arw exec "git status --short"')
        .replace("arw exec -- 'npm test'", 'arw exec "npm test"')
        .replace('arw write notes.txt --file ./local-text.txt', `arw edit --input '{"path":"notes.txt","edits":[{"oldText":"EXACT_OLD_TEXT","newText":"NEW_TEXT"}]}'`)
        .replace('arw git-push --path subproject', 'arw git-push subproject')
        .replace("arw write notes.txt --content 'text'","arw write REMOTE_PATH --file LOCAL_COMPLETE_FILE")
        .replace('Use known commands directly.', 'For partial changes use arw edit with exact oldText/newText fields in the JSON object. arw write replaces the ENTIRE file; provide the complete literal content in its JSON content field. Never use sample values or placeholders to probe write on an existing project file. ARW saves a snapshot before writing. Blank writes require allowEmpty:true.\nUse known commands directly.')
    const invocation=requirePathCommand?`\nCLI invocation rules (mandatory): Invoke ${command} directly by its command name through PATH. Never construct, copy, discover or invoke an absolute installation path to the CLI, including Tabby plugin directories, dist/bin wrappers or dist/arw.cjs. Do not assign such a path to a shell variable, invoke it with PowerShell &, or run it through node. Do not inspect .awm/workspace.json to locate the executable; the binding is automatic. If ${command} cannot be resolved or fails to start, report the command and error and ask for PATH/installation repair; do not fall back to an absolute path.\n`:''
    return (command==='arw'?guidance:guidance.replace(/\barw(?=\s)/g,command))+invocation
}

export function ensurePlaceholderGuidance(placeholder:string,remoteRoot:string,migrate=true):void {
    if(migrate)removeGeneratedAgentGuidance(placeholder)
    try{writeFileSync(join(placeholder,'AGENTS.md'),placeholderGuidance(remoteRoot),{mode:0o600,flag:'wx'})}
    catch(error){
        if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error
        if(!migrate)return
        const file=join(placeholder,'AGENTS.md')
        if(lstatSync(file).isFile()){
            const content=readFileSync(file,'utf8')
            if([previousWritePlaceholderGuidance(remoteRoot),previousPlaceholderGuidance(remoteRoot),skillPlaceholderGuidance(remoteRoot),previousCurrentPlaceholderGuidance(remoteRoot),previousAuthorizationPlaceholderGuidance(remoteRoot),previousAuthorizationPlaceholderGuidance(remoteRoot).replace("Use known commands directly.","Use arw list/read/search/find to inspect project files and arw write/edit/create/delete/move/chmod to change them. Reserve arw exec for shell tasks such as builds, tests, Git and process diagnostics. Never use exec for project file operations such as cat, grep, sed, tee, cp, mv, rm, touch, shell redirection, heredocs or scripts.\nUse known commands directly."),previousAuthorizationPlaceholderGuidance(remoteRoot).replace("Use known commands directly.","For regular workspace bindings, use arw list/read/search/find to inspect project files and arw write/edit/create/delete/move/chmod to change them. For terminal-mode bindings (terminalOnly in .awm/workspace.json), use arw exec for all project operations, including reading, creating, editing, moving and deleting files. For example: arw exec -- 'touch test'.\nUse known commands directly.")].includes(content))writeFileSync(file,placeholderGuidance(remoteRoot),{mode:0o600})
        }
    }
}

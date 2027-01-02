export const help = `awm — Tabby AI session collaboration

Run inside an AI pane opened by AI Workspace Manager.
Commands are scoped to this Tabby window and workspace. Output is JSON.

  awm list                     List live peers, including yourself
  awm status [session-id]      Show a session (default: yourself)
  awm focus <session-id>       Reveal a pane without typing into it
  awm send <session-id> <text> Deliver a message to a peer's inbox
  awm broadcast <text>         Send a message to every other peer in this workspace
  awm inbox [--read]           List messages, optionally mark them as read
  awm reply <message-id> <text>  Reply to the sender of an inbox message
  awm wait [seconds]           Wait for unread messages (default 30, max 300)
  awm open [agent]             Open another AI pane in this workspace
  awm close <session-id>       Close another AI pane in this workspace
  awm task create --to <id> <text>  Create a task for a peer
  awm task list                List tasks in this workspace
  awm task done <task-id>      Mark a task as done
  awm team create <name>       Create a team in this workspace
  awm team list                List teams in this workspace
  awm team add <name> <id...>  Add peers to a team
  awm --version                Print the CLI version

Use a single - as text to read UTF-8 from stdin. Messages are not terminal
commands or prompts. Read them with awm inbox; closing a pane clears its inbox.`

export const maxMessageBytes = 4096
export type Command =
    | { action:'list' }
    | { action:'status'; id?:number }
    | { action:'focus'; id:number }
    | { action:'send'|'reply'; id:number; text:string }
    | { action:'broadcast'; text:string }
    | { action:'inbox'; read:boolean }
    | { action:'wait'; seconds:number }
    | { action:'open'; agent?:string }
    | { action:'close'; id:number }
    | { action:'task-create'; to:number; text:string }
    | { action:'task-list' }
    | { action:'task-done'; id:number }
    | { action:'team-create'; name:string }
    | { action:'team-list' }
    | { action:'team-add'; name:string; ids:number[] }

function number(value:string):number {
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw Error('Expected a positive integer')
    return Number(value)
}

function message(value:string):string {
    if(!value.trim()||Buffer.byteLength(value)>maxMessageBytes||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)){
        throw Error('Expected nonempty text up to 4096 UTF-8 bytes without terminal controls')
    }
    return value
}

function name(value:string):string {
    if(!value.trim()||value.length>64||/[\x00-\x1f\x7f]/.test(value))throw Error('Expected a nonempty team name up to 64 characters')
    return value.trim()
}

export function parse(args:string[]):Command {
    const [action,value,...rest]=args
    switch(action){
        case 'list': if(args.length===1)return {action};break
        case 'status': if(!rest.length)return {action,id:value===undefined?undefined:number(value)};break
        case 'focus': if(args.length===2)return {action,id:number(value)};break
        case 'inbox': if(!rest.length&&(value===undefined||value==='--read'))return {action,read:value==='--read'};break
        case 'wait': {
            const seconds=value===undefined?30:number(value)
            if(!rest.length&&seconds<=300)return {action,seconds}
            break
        }
        case 'send': case 'reply': return {action,id:number(value),text:message(rest.join(' '))}
        case 'broadcast': if(args.length>=2)return {action,text:message(args.slice(1).join(' '))};break
        case 'open': if(args.length===1||args.length===2&&value)return {action,agent:value};break
        case 'close': if(args.length===2)return {action,id:number(value)};break
        case 'task': {
            if(value==='list'&&args.length===2)return {action:'task-list'}
            if(value==='done'&&args.length===3)return {action:'task-done',id:number(rest[0])}
            if(value==='create'){
                const offset=rest[0]==='--to'?1:0
                if(rest.length>=offset+2)return {action:'task-create',to:number(rest[offset]),text:message(rest.slice(offset+1).join(' '))}
            }
            break
        }
        case 'team': {
            if(value==='list'&&args.length===2)return {action:'team-list'}
            if(value==='create'&&args.length>=3)return {action:'team-create',name:name(args.slice(2).join(' '))}
            if(value==='add'&&args.length>=4)return {action:'team-add',name:name(args[2]),ids:args.slice(3).map(number)}
            break
        }
    }
    throw Error('Invalid arguments. Run awm --help')
}

// Never accept a file path or network address from a profile.
export function socketPath(windowId:string):string {
    if(!/^[a-f0-9]{32}$/.test(windowId))throw Error('Invalid AWM window')
    return process.platform==='win32'?`\\\\.\\pipe\\awm-${windowId}`:`/tmp/awm-${windowId}.sock`
}

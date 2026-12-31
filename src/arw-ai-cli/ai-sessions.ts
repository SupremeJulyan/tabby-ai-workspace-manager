import { Subject, Subscription } from 'rxjs'
import type { BaseTerminalTabComponent } from 'tabby-terminal'
import { isAiPane, paneWorkspace } from '../shared/pane-kind'
import { leafName } from '../shared/workspace-name'
import { aiExecutableName } from './ai-command'
import { t } from '../shared/i18n'

type Terminal = BaseTerminalTabComponent<any>
type PiState = 'idle'|'working'|'blocked'|'done'|'error'
export interface AiSession {
    id:number
    terminal:Terminal
    agent:string
    workspace:string
    location:string
    state:PiState|'unknown'
}

/** Pi OSC 7501 root records. Keep only an unfinished frame, never decode the optional message. */
export function piStatusReader(report:(state:AiSession['state'])=>void):(chunk:string)=>void {
    const prefix='\x1b]7501;'
    const frame=/\x1b\]7501;state=(?:clear|(idle|working|blocked|done|error):app=pi(?::kind=[a-z]{1,32})?(?::msg=[A-Za-z0-9+/=]{1,2732})?)(?:\x07|\x1b\\)/g
    let partial=''
    return chunk=>{
        const data=partial+chunk
        partial=''
        let match:RegExpExecArray|null
        while((match=frame.exec(data)))report(match[1] as PiState||'unknown')
        // ST itself can straddle chunks. An embedded escape cancels the old record.
        const end=data.endsWith('\x1b')?data.length-2:data.length-1
        const start=data.lastIndexOf('\x1b',end)
        if(start>=0&&data.length-start<=2800&&data.startsWith(prefix,start)&&!data.includes('\x07',start))partial=data.slice(start)
        else {
            const last=data.lastIndexOf('\x1b')
            if(last>=0&&data.length-last<prefix.length&&prefix.startsWith(data.slice(last)))partial=data.slice(last)
        }
    }
}

/** Identity follows the live pane, not the shared workspace, agent configuration or PTY. */
export class AiSessions {
    readonly changed=new Subject<void>()
    readonly list:AiSession[]=[]
    private nextId=1

    attach(terminal:Terminal):AiSession|undefined {
        if(!isAiPane(terminal))return
        const existing=this.list.find(item=>item.terminal===terminal)
        if(existing)return existing
        const workspace=paneWorkspace(terminal)!
        const options=terminal.profile.options
        const agent=aiExecutableName(options.env.ARW_AGENT_COMMAND||options.command||'AI')
        const host=workspace.host?`${workspace.user?workspace.user+'@':''}${workspace.host}${workspace.port&&workspace.port!==22?':'+workspace.port:''}`:''
        const item:AiSession={id:this.nextId++,terminal,agent,state:'unknown',
            workspace:[host,leafName(workspace.root)].filter(Boolean).join(' · '),
            location:[host,workspace.root].filter(Boolean).join(' · ')}
        this.list.push(item)
        this.list.sort((a,b)=>a.location.localeCompare(b.location)||a.id-b.id)
        const lifetime=agent==='pi'?this.watchPi(item):new Subscription()
        lifetime.add(terminal.destroyed$.subscribe(()=>{
            lifetime.unsubscribe()
            this.list.splice(this.list.indexOf(item),1)
            this.changed.next()
        }))
        this.changed.next()
        return item
    }

    /** Send only to a Pi pane that reported it is ready for input. Never retry or guess. */
    sendPrompt(id:number,text:string):{ok:true}|{ok:false;error:string} {
        const item=this.list.find(entry=>entry.id===id)
        if(!item)return {ok:false,error:t('目标 AI 会话不存在')}
        if(item.agent!=='pi'||!['idle','done'].includes(item.state))return {ok:false,error:t('目标 AI 会话当前不可接收输入')}
        const session=item.terminal.session
        if(!session?.open)return {ok:false,error:t('目标 AI 会话当前不可接收输入')}
        const normalized=text.replace(/\r\n?/g,'\n')
        if(!normalized.trim())return {ok:false,error:t('审查任务为空')}
        if(/[\x00-\x08\x0b-\x1f\x7f]/.test(normalized))return {ok:false,error:t('审查任务包含终端控制字符，无法发送')}
        if(normalized.includes('\n')&&!item.terminal.frontend?.supportsBracketedPaste())return {ok:false,error:t('目标终端不支持多行粘贴')}
        const input=normalized.includes('\n')?`\x1b[200~${normalized}\x1b[201~`:normalized
        try{item.terminal.sendInput(input+'\r')}
        catch(error){return {ok:false,error:String(error)}}
        return {ok:true}
    }

    private watchPi(item:AiSession):Subscription {
        const lifetime=new Subscription()
        const update=(state:AiSession['state'])=>{
            if(lifetime.closed||item.state===state)return
            item.state=state
            this.changed.next()
        }
        let active:Subscription|undefined
        const bind=(session:Terminal['session'])=>{
            active?.unsubscribe()
            if(!session)return
            const connection=new Subscription(()=>update('unknown'))
            active=connection
            connection.add(session.output$.subscribe(piStatusReader(update)))
            connection.add(session.closed$.subscribe(()=>connection.unsubscribe()))
            connection.add(session.destroyed$.subscribe(()=>connection.unsubscribe()))
        }
        bind(item.terminal.session)
        lifetime.add(item.terminal.sessionChanged$.subscribe(bind))
        lifetime.add(()=>active?.unsubscribe())
        return lifetime
    }
}

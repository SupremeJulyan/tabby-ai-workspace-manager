import { Subject, Subscription } from 'rxjs'
import type { BaseTerminalTabComponent } from 'tabby-terminal'
import { isAiPane, paneWorkspace } from '../shared/pane-kind'
import { leafName } from '../shared/workspace-name'
import { aiExecutableName } from './ai-command'
import { t } from '../shared/i18n'

type Terminal = BaseTerminalTabComponent<any>
export type AgentState = 'idle'|'working'|'blocked'|'done'|'error'
export interface AiSession {
    id:number
    terminal:Terminal
    agent:string
    workspace:string
    location:string
    preview?:string
    state:AgentState|'unknown'
}

/** Keep only a short preview of the last submitted prompt; never persist input or PTY logs. */
export function promptPreview(text:string):string|undefined {
    const normalized=text.replace(/\r\n?/g,'\n').trim()
        .replace(/^[❯›>❱»┃│▌]+\s*/u,'').replace(/\s+/g,' ').trim()
    if(!normalized||/^[/!]|password|passphrase|secret|token\s*[:=]|api[ _-]?key\s*[:=]|密码|口令|密钥/iu.test(normalized))return
    const chars=Array.from(normalized)
    return chars.length>60?chars.slice(0,60).join('')+'…':normalized
}

const STATUS_PREFIX='\x1b]7501;'
const TITLE_PREFIXES=['\x1b]0;','\x1b]2;']
// Root records only. Child records carry an id and must not overwrite the pane summary.
const STATUS_APPS=new Set(['pi','codex','opencode','claude','claude-code','gemini','copilot','cursor','grok'])

function parseProgramStatus(body:string):AgentState|'unknown'|undefined {
    const pairs=new Map<string,string>()
    for(const part of body.split(':')){
        const index=part.indexOf('=')
        if(index>0)pairs.set(part.slice(0,index),part.slice(index+1))
    }
    const state=pairs.get('state')
    if(state==='clear')return pairs.get('id')?undefined:'unknown'
    if(!['idle','working','blocked','done','error'].includes(state??''))return undefined
    if(pairs.get('id'))return undefined
    if((pairs.get('msg')?.length??0)>2732)return undefined
    const app=pairs.get('app')
    if(!app||!STATUS_APPS.has(app))return undefined
    return state as AgentState
}

/** Read OSC 7501 root records and answer support queries for any AI pane. */
export function programStatusReader(report:(state:AiSession['state'])=>void,onQuery?:(frame:string)=>void):(chunk:string)=>void {
    let buffer=''
    return chunk=>{
        buffer+=chunk
        for(;;){
            const start=buffer.indexOf(STATUS_PREFIX)
            if(start<0){
                buffer=buffer.slice(-(STATUS_PREFIX.length-1))
                return
            }
            if(start>0)buffer=buffer.slice(start)
            const bel=buffer.indexOf('\x07',STATUS_PREFIX.length)
            const st=buffer.indexOf('\x1b\\',STATUS_PREFIX.length)
            const end=bel<0?st:st<0?bel:Math.min(bel,st)
            if(end<0){
                if(buffer.length>4096)buffer=''
                return
            }
            const terminatorLength=end===bel?1:2
            const body=buffer.slice(STATUS_PREFIX.length,end)
            const frame=buffer.slice(0,end+terminatorLength)
            buffer=buffer.slice(end+terminatorLength)
            if(body.startsWith('?')){onQuery?.(frame);continue}
            const state=parseProgramStatus(body)
            if(state)report(state)
        }
    }
}
export const piStatusReader=programStatusReader

/** Gemini CLI reports Ready/Action Required/Working through its dynamic window title. */
export function geminiTitleReader(report:(state:AiSession['state'])=>void):(chunk:string)=>void {
    let buffer=''
    return chunk=>{
        buffer+=chunk
        for(;;){
            let start=-1,prefix=''
            for(const candidate of TITLE_PREFIXES){
                const index=buffer.indexOf(candidate)
                if(index>=0&&(start<0||index<start)){start=index;prefix=candidate}
            }
            if(start<0){
                buffer=buffer.slice(-(Math.max(...TITLE_PREFIXES.map(value=>value.length))-1))
                return
            }
            if(start>0)buffer=buffer.slice(start)
            const bel=buffer.indexOf('\x07',prefix.length)
            const st=buffer.indexOf('\x1b\\',prefix.length)
            const end=bel<0?st:st<0?bel:Math.min(bel,st)
            if(end<0){
                if(buffer.length>4096)buffer=''
                return
            }
            const title=buffer.slice(prefix.length,end)
            buffer=buffer.slice(end+(end===bel?1:2))
            const state=title.includes('✋')?'blocked':title.includes('✦')?'working':title.includes('◇')?'idle':undefined
            if(state)report(state)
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
        const executable=aiExecutableName(options.env.ARW_AGENT_COMMAND||options.command||'AI')
        const agent=options.env.ARW_AGENT_NAME?.trim()||executable
        const host=workspace.host?`${workspace.user?workspace.user+'@':''}${workspace.host}${workspace.port&&workspace.port!==22?':'+workspace.port:''}`:''
        const item:AiSession={id:this.nextId++,terminal,agent,state:'unknown',
            workspace:[host,leafName(workspace.root)].filter(Boolean).join(' · '),
            location:[host,workspace.root].filter(Boolean).join(' · ')}
        this.list.push(item)
        this.list.sort((a,b)=>a.location.localeCompare(b.location)||a.id-b.id)
        const lifetime=this.watch(item,executable)
        lifetime.add(terminal.destroyed$.subscribe(()=>{
            lifetime.unsubscribe()
            this.list.splice(this.list.indexOf(item),1)
            this.changed.next()
        }))
        this.changed.next()
        return item
    }

    /** Idle does not mean the input buffer is empty. Paste without submitting any draft. */
    sendPrompt(id:number,text:string):{ok:true}|{ok:false;error:string} {
        const item=this.list.find(entry=>entry.id===id)
        if(!item)return {ok:false,error:t('目标 AI 会话不存在')}
        if(!['idle','done'].includes(item.state))return {ok:false,error:t('目标 AI 会话当前不可接收输入')}
        const session=item.terminal.session
        if(!session?.open)return {ok:false,error:t('目标 AI 会话当前不可接收输入')}
        const normalized=text.replace(/\r\n?/g,'\n')
        if(!normalized.trim())return {ok:false,error:t('审查任务为空')}
        if(/[\x00-\x08\x0b-\x1f\x7f]/.test(normalized))return {ok:false,error:t('审查任务包含终端控制字符，无法粘贴')}
        if(normalized.includes('\n')&&!item.terminal.frontend?.supportsBracketedPaste())return {ok:false,error:t('目标终端不支持多行粘贴')}
        // ConPTY can encode LF as Ctrl+Enter in keyboard protocol mode. Paste CR instead.
        const pasted=process.platform==='win32'?normalized.replace(/\n/g,'\r'):normalized
        const input=normalized.includes('\n')?`\x1b[200~${pasted}\x1b[201~`:pasted
        try{item.terminal.sendInput(input)}
        catch(error){return {ok:false,error:String(error)}}
        return {ok:true}
    }

    private watch(item:AiSession,executable:string):Subscription {
        const lifetime=new Subscription()
        let draft=''
        const update=(state:AiSession['state'])=>{
            if(state==='blocked'||state==='working')draft=''
            if(lifetime.closed||item.state===state)return
            item.state=state
            this.changed.next()
        }
        const terminal=item.terminal
        const observeInput=()=>{
            lifetime.add(terminal.input$.subscribe(input=>{
                if(item.state==='blocked'||item.state==='working')return
                const data=input.toString()
                if(/^(?:\r|\n|\x1b\[13(?:;1)?u)$/.test(data)){
                    const preview=promptPreview(draft)
                    draft=''
                    if(preview&&preview!==item.preview){item.preview=preview;this.changed.next()}
                    return
                }
                if(data==='\x03'||data==='\x1b'){draft='';return}
                if(data==='\x7f'||data==='\b'){draft=Array.from(draft).slice(0,-1).join('');return}
                const text=data.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'')
                    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g,'').replace(/\r\n?|\n/g,' ')
                // Keep the prefix: dropping it could turn a long shell command into a preview.
                if(!/[\x00-\x1f\x7f-\x9f]/u.test(text))draft+=text.slice(0,1000-draft.length)
            }))
        }
        if(terminal.frontendIsReady)observeInput()
        else lifetime.add(terminal.frontendReady$?.subscribe(observeInput))
        let active:Subscription|undefined
        const bind=(session:Terminal['session'])=>{
            active?.unsubscribe()
            if(!session)return
            const connection=new Subscription(()=>update('unknown'))
            active=connection
            let lastQuery='',lastQueryAt=0
            const status=programStatusReader(update,frame=>{
                const now=Date.now()
                if(frame===lastQuery&&now-lastQueryAt<500)return
                lastQuery=frame;lastQueryAt=now
                try{item.terminal.sendInput(frame)}catch{}
            })
            const title=executable==='gemini'?geminiTitleReader(update):undefined
            connection.add(session.output$.subscribe(chunk=>{status(chunk);title?.(chunk)}))
            connection.add(session.closed$.subscribe(()=>connection.unsubscribe()))
            connection.add(session.destroyed$.subscribe(()=>connection.unsubscribe()))
        }
        bind(item.terminal.session)
        lifetime.add(item.terminal.sessionChanged$.subscribe(bind))
        lifetime.add(()=>active?.unsubscribe())
        return lifetime
    }
}

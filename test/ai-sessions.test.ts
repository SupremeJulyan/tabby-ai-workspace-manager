import test from 'node:test'
import assert from 'node:assert/strict'
import { Subject } from 'rxjs'
import { AiSessions, geminiTitleReader, programStatusReader, promptPreview } from '../src/arw-ai-cli/ai-sessions'
import { shellCommand, shellEnvironment } from '../src/arw-ai-cli/shell'
import { collapsedAiPanes } from '../src/arw-ai-cli/collapsed-panes'
import { revealAiPane } from '../src/shared/activate-workspace-panes'
import { selectedStackedPane } from '../src/shared/pane-layout'
import { selectAiWorkspace, updateWorkspaceVisibility, workspaceHiddenPanes } from '../src/shared/workspace-pane-visibility'
import { registerSmallScreen, selectedScreenLayer } from '../src/shared/small-screen'

const osc=(body:string)=>`\x1b]7501;${body}\x1b\\`
const working=osc('state=working:app=pi')
const blocked=osc('state=blocked:app=pi:kind=permission:msg=VHJ1c3Q/')
const pty=()=>({open:true,output$:new Subject<string>(),closed$:new Subject<void>(),destroyed$:new Subject<void>()})
function pane(command='pi',root='/project') {
    const sent:string[]=[]
    return {sent,profile:{type:'local',options:{env:{ARW_AGENT_COMMAND:command,ARW_WORKSPACE_ROOT:root,
        ARW_WORKSPACE_KIND:'remote',ARW_WORKSPACE_HOST:'host',ARW_WORKSPACE_USER:'alice',ARW_PANE_LAYOUT:'stacked'}}},
        session:pty(),sessionChanged$:new Subject<ReturnType<typeof pty>|null>(),destroyed$:new Subject<void>(),
        input$:new Subject<string>(),frontendIsReady:true,
        frontend:{supportsBracketedPaste:()=>true},sendInput:(data:string)=>{sent.push(data)}}
}

test('OSC 7501 accepts fragmented and adjacent reports, not prompts, queries or foreign records',()=>{
    const states:string[]=[],queries:string[]=[],read=programStatusReader(state=>states.push(state),frame=>queries.push(frame))
    read('state=idle:app=pi'+osc('?')+osc('state=working:app=other')+osc('state=blocked:app=pi:msg='+'a'.repeat(3000)))
    read('\x1b]7501;state=idle:app=pi\x07'+working)
    for(const ch of blocked)read(ch)
    read(osc('state=done:app=codex')+osc('state=error:app=opencode:msg=ZXJy')+osc('state=clear'))
    assert.deepEqual(states,['idle','working','blocked','done','error','unknown'])
    assert.deepEqual(queries,[osc('?')])
})

test('Gemini title icons report working, blocked and idle states',()=>{
    const states:string[]=[],read=geminiTitleReader(state=>states.push(state))
    read('\x1b]0;✋ Action Required\x07')
    for(const ch of '\x1b]2;✦ Working\x1b\\')read(ch)
    read('\x1b]0;◇ Ready\x07')
    assert.deepEqual(states,['blocked','working','idle'])
})

test('a custom display name never changes the CLI status protocol',()=>{
    const sessions=new AiSessions(),terminal=pane('C:\\tools\\gemini.cmd')
    Object.assign(terminal.profile.options.env,{ARW_AGENT_NAME:'Gemini 内网'})
    const item=sessions.attach(terminal as any)!
    assert.equal(item.agent,'Gemini 内网')
    terminal.session.output$.next('\x1b]2;✦ Working\x07')
    assert.equal(item.state,'working')
    terminal.destroyed$.next()
})

test('mainstream panes on one SSH workspace keep separate status through reattachment and PTY replacement',()=>{
    const sessions=new AiSessions(),left=pane(),right=pane('/bin/pi'),other=pane('codex')
    const a=sessions.attach(left as any)!,b=sessions.attach(right as any)!,c=sessions.attach(other as any)!
    assert.notEqual(a.id,b.id)
    assert.equal(a.location,'alice@host · /project')
    left.session.output$.next(working);right.session.output$.next(blocked);other.session.output$.next(osc('state=working:app=codex'))
    assert.deepEqual(sessions.list.map(item=>item.state),['working','blocked','working'])
    assert.equal(sessions.attach(right as any),b)
    assert.equal(b.state,'blocked')
    const replacement=pty()
    right.sessionChanged$.next(replacement)
    assert.equal(b.state,'unknown')
    replacement.output$.next(working);right.session.output$.next(blocked);right.session.closed$.next()
    assert.equal(b.state,'working')
    replacement.closed$.next();replacement.output$.next(blocked)
    assert.equal(b.state,'unknown')
    left.destroyed$.next();right.destroyed$.next();other.destroyed$.next()
    assert.equal(sessions.list.length,0)
    assert.equal(left.session.output$.observed,false)
    assert.equal(right.sessionChanged$.observed,false)
    assert.equal(replacement.output$.observed,false)
})

test('review prompts paste only into ready panes without pressing Enter on an existing draft',()=>{
    const sessions=new AiSessions(),ready=pane(),blockedPane=pane(),other=pane('codex')
    const a=sessions.attach(ready as any)!,b=sessions.attach(blockedPane as any)!,c=sessions.attach(other as any)!
    ready.session.output$.next(osc('state=idle:app=pi'))
    blockedPane.session.output$.next(blocked)
    other.session.output$.next(osc('state=idle:app=codex'))
    assert.deepEqual(sessions.sendPrompt(a.id,'line 1\nline 2\r\nline 3\r中文'),{ok:true})
    const newline=process.platform==='win32'?'\r':'\n'
    assert.deepEqual(ready.sent,[`\x1b[200~line 1${newline}line 2${newline}line 3${newline}中文\x1b[201~`])
    assert.equal(sessions.sendPrompt(b.id,'review').ok,false)
    assert.deepEqual(sessions.sendPrompt(c.id,'review'),{ok:true})
    assert.equal(other.sent.at(-1),'review')
    assert.equal(sessions.sendPrompt(999,'review').ok,false)
    ready.session.output$.next(osc('state=done:app=pi'))
    ready.frontend={supportsBracketedPaste:()=>false}
    assert.equal(sessions.sendPrompt(a.id,'line 1\nline 2').ok,false)
    assert.deepEqual(sessions.sendPrompt(a.id,'single line'),{ok:true})
    assert.equal(ready.sent.at(-1),'single line')
    assert.equal(sessions.sendPrompt(a.id,'bad\x1b[2J').ok,false)
    ready.session.open=false;ready.session.closed$.next()
    assert.equal(sessions.sendPrompt(a.id,'review').ok,false)
    ready.destroyed$.next();blockedPane.destroyed$.next();other.destroyed$.next()
})

test('AI session preview keeps only the last submitted prompt, truncated and without sensitive input',()=>{
    const sessions=new AiSessions(),terminal=pane('pi')
    const item=sessions.attach(terminal as any)!
    terminal.session.output$.next(osc('state=idle:app=pi'))
    terminal.input$.next('请检查登录功能')
    terminal.input$.next('\r')
    assert.equal(item.preview,'请检查登录功能')
    terminal.input$.next('password: hunter2')
    terminal.input$.next('\r')
    assert.equal(item.preview,'请检查登录功能')
    terminal.input$.next('!awm list')
    terminal.input$.next('\r')
    assert.equal(item.preview,'请检查登录功能')
    terminal.input$.next('!'+ 'x'.repeat(1100))
    terminal.input$.next('\r')
    terminal.session.output$.next(osc('state=blocked:app=pi:kind=permission'))
    terminal.input$.next('private answer')
    terminal.session.output$.next(osc('state=idle:app=pi'))
    terminal.input$.next('\r')
    assert.equal(item.preview,'请检查登录功能')
    terminal.input$.next('a'.repeat(80))
    terminal.input$.next('\r')
    assert.equal(item.preview,'a'.repeat(60)+'…')
    assert.equal(promptPreview('  > 修复  设置页  '),'修复 设置页')
    assert.equal(promptPreview('/review'),undefined)
    terminal.destroyed$.next()
})

test('AI panes answer OSC 7501 support queries without echoing duplicate replies',()=>{
    const sessions=new AiSessions(),terminal=pane('claude')
    const item=sessions.attach(terminal as any)!
    terminal.session.output$.next('\x1b]7501;?\x1b\\')
    assert.deepEqual(terminal.sent,['\x1b]7501;?\x1b\\'])
    terminal.session.output$.next('\x1b]7501;?\x1b\\')
    assert.equal(terminal.sent.length,1)
    terminal.session.output$.next(osc('state=blocked:app=claude:kind=permission'))
    assert.equal(item.state,'blocked')
    terminal.destroyed$.next()
})

test('native OpenCode uses the TUI status plugin without overriding an explicit configuration',()=>{
    const env={ARW_AGENT_COMMAND:'C:\\tools\\opencode.cmd'}
    const saved=process.env.OPENCODE_TUI_CONFIG
    try{
        delete process.env.OPENCODE_TUI_CONFIG
        assert.match(shellEnvironment({command:'pwsh'},env).OPENCODE_TUI_CONFIG,/opencode-tui\.json$/)
        assert.equal(shellEnvironment({command:'wsl.exe'},env).OPENCODE_TUI_CONFIG,undefined)
        assert.equal(shellEnvironment({command:'pwsh',env:{OPENCODE_TUI_CONFIG:'custom.json'}},env).OPENCODE_TUI_CONFIG,'custom.json')
        process.env.OPENCODE_TUI_CONFIG='user.json'
        assert.equal(shellEnvironment({command:'bash'},env).OPENCODE_TUI_CONFIG,undefined)
    }finally{if(saved===undefined)delete process.env.OPENCODE_TUI_CONFIG;else process.env.OPENCODE_TUI_CONFIG=saved}
})

test('Pi status is enabled per launch, respects opt-out and crosses the WSL shell boundary',()=>{
    const shell={command:'wsl.exe',args:[],shellType:'unix' as const}
    const env=shellEnvironment(shell,{ARW_AGENT_COMMAND:'C:\\Program Files\\pi.cmd'})
    assert.equal(env.PI_PROGRAM_STATUS,process.env.PI_PROGRAM_STATUS==='0'?'0':'1')
    assert.equal(shellEnvironment(shell,{ARW_AGENT_COMMAND:'codex'}).PI_PROGRAM_STATUS,undefined)
    assert.equal(shellEnvironment({...shell,env:{PI_PROGRAM_STATUS:'0'}},{ARW_AGENT_COMMAND:'pi'}).PI_PROGRAM_STATUS,'0')
    const launch=shellCommand({...shell,env:{...env,PI_PROGRAM_STATUS:'1'}},['pi','--continue'])
    assert.match(launch.args.join(' '),/export PI_PROGRAM_STATUS=.*; exec /)
})

test('locating a session selects the exact hidden, collapsed, stacked pane and small-screen layer',()=>{
    const first=pane(),target=pane(),other=pane('pi','/other'),panes=[first,target,other]
    let selected:unknown,focused:unknown
    const split={getAllTabs:()=>panes,focus:(pane:unknown)=>{focused=pane}}
    const app={selectTab:(tab:unknown)=>{selected=tab}}
    const unregister=registerSmallScreen(app,()=>true)
    try {
        selectAiWorkspace(split,other);updateWorkspaceVisibility(split,panes);collapsedAiPanes.add(target)
        assert.equal(workspaceHiddenPanes.has(target),true)
        revealAiPane(app as any,split as any,target as any)
        assert.equal(selected,split);assert.equal(focused,target)
        assert.equal(selectedScreenLayer(split),'ai')
        assert.equal(selectedStackedPane(split,'ai',[first,target]),target)
        assert.equal(collapsedAiPanes.has(target),false)
        assert.equal(workspaceHiddenPanes.has(target),false)
        assert.equal(workspaceHiddenPanes.has(other),true)
    }finally{unregister()}
})

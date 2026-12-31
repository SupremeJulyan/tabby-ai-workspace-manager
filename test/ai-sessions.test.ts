import test from 'node:test'
import assert from 'node:assert/strict'
import { Subject } from 'rxjs'
import { AiSessions, piStatusReader } from '../src/arw-ai-cli/ai-sessions'
import { shellCommand, shellEnvironment } from '../src/arw-ai-cli/shell'
import { collapsedAiPanes } from '../src/arw-ai-cli/collapsed-panes'
import { revealAiPane } from '../src/shared/activate-workspace-panes'
import { selectedStackedPane } from '../src/shared/pane-layout'
import { selectAiWorkspace, updateWorkspaceVisibility, workspaceHiddenPanes } from '../src/shared/workspace-pane-visibility'
import { registerSmallScreen, selectedScreenLayer } from '../src/shared/small-screen'

const osc=(body:string)=>`\x1b]7501;${body}\x1b\\`
const working=osc('state=working:app=pi')
const blocked=osc('state=blocked:app=pi:kind=permission:msg=VHJ1c3Q/')
const pty=()=>({output$:new Subject<string>(),closed$:new Subject<void>(),destroyed$:new Subject<void>()})
function pane(command='pi',root='/project') {
    return {profile:{type:'local',options:{env:{ARW_AGENT_COMMAND:command,ARW_WORKSPACE_ROOT:root,
        ARW_WORKSPACE_KIND:'remote',ARW_WORKSPACE_HOST:'host',ARW_WORKSPACE_USER:'alice',ARW_PANE_LAYOUT:'stacked'}}},
        session:pty(),sessionChanged$:new Subject<ReturnType<typeof pty>|null>(),destroyed$:new Subject<void>()}
}

test('Pi OSC 7501 accepts fragmented and adjacent reports, not prompts, queries or foreign records',()=>{
    const states:string[]=[],read=piStatusReader(state=>states.push(state))
    read('state=idle:app=pi'+osc('?')+osc('state=working:app=other')+osc('state=blocked:app=pi:msg='+'a'.repeat(3000)))
    read('\x1b]7501;state=idle:app=pi\x07'+working)
    for(const ch of blocked)read(ch)
    read(osc('state=done:app=pi')+osc('state=error:app=pi:msg=ZXJy')+osc('state=clear'))
    assert.deepEqual(states,['idle','working','blocked','done','error','unknown'])
})

test('two Pi panes on one SSH workspace keep separate status through reattachment and PTY replacement',()=>{
    const sessions=new AiSessions(),left=pane(),right=pane('/bin/pi'),other=pane('codex')
    const a=sessions.attach(left as any)!,b=sessions.attach(right as any)!,c=sessions.attach(other as any)!
    assert.notEqual(a.id,b.id)
    assert.equal(a.location,'alice@host · /project')
    left.session.output$.next(working);right.session.output$.next(blocked);other.session.output$.next(working)
    assert.deepEqual(sessions.list.map(item=>item.state),['working','blocked','unknown'])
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

import test from 'node:test'
import assert from 'node:assert/strict'
import { paneMatchesWorkspace } from '../src/shared/pane-kind'
import { activateWorkspacePanes } from '../src/shared/activate-workspace-panes'
import { selectStackedPane, selectedStackedPane, stackedHiddenPanes } from '../src/shared/pane-layout'

test('nested saved workspaces and sibling paths stay distinct',()=>{
    const workspace={kind:'local' as const,root:'/projects/app'}
    for(const root of ['/projects','/projects/app/sub','/projects/application']){
        assert.equal(paneMatchesWorkspace({workspace:{...workspace,root}},workspace),false)
    }
    assert.equal(paneMatchesWorkspace({workspace:{...workspace,root:'/projects/app/'}},workspace),true)
})

test('remote identity must match host, port and user, including restored file metadata',()=>{
    const identity={kind:'remote' as const,root:'/app',host:'server',port:2222,user:'alice'}
    assert.equal(paneMatchesWorkspace({arwWorkspaceIdentity:identity},identity),true)
    for(const change of [{host:'other'},{port:22},{user:'bob'}]){
        assert.equal(paneMatchesWorkspace({arwWorkspaceIdentity:{...identity,...change}},identity),false)
    }
    assert.equal(paneMatchesWorkspace({profile:{options:{env:{ARW_WORKSPACE_ROOT:'/app',ARW_WORKSPACE_KIND:'remote'}}}},identity),false)
})

test('activation prefers the current matching tab and selects only once',()=>{
    const workspace={kind:'local' as const,root:'/app'}
    const first={arwFilePane:true,workspace},second={arwFilePane:true,workspace}
    const selections:unknown[]=[]
    const app:any={tabs:[first,second],activeTab:second,selectTab(tab:unknown){selections.push(tab)}}
    assert.equal(activateWorkspacePanes(app,workspace),true)
    assert.deepEqual(selections,[second])
    selections.length=0
    assert.equal(activateWorkspacePanes(app,{...workspace,root:'/elsewhere'}),false)
    assert.deepEqual(selections,[])
})

test('switching to an empty workspace hides old panes and switching back keeps the same sessions',async()=>{
    const {workspaceHiddenPanes}=await import('../src/shared/workspace-pane-visibility')
    class Container {
        orientation='h';children:any[]=[];ratios:number[]=[]
        getAllTabs():any[]{return this.children.flatMap(child=>child instanceof Container?child.getAllTabs():[child])}
    }
    const identity={kind:'local' as const,root:'/one'}
    const file={arwFilePane:true,workspace:identity,arwPaneLayout:'stacked'}
    const ai={profile:{options:{env:{ARW_WORKSPACE_ROOT:'/one',ARW_WORKSPACE_KIND:'local',ARW_PANE_LAYOUT:'stacked'}}}}
    const terminal={}
    let focused:any=file
    const split:any={root:new Container(),getAllTabs(){return this.root.getAllTabs()},getFocusedTab(){return focused},focus(tab:any){focused=tab},maximize(){},layout(){}}
    split.root.children=[terminal,file,ai];split.root.ratios=[.4,.3,.3]
    const app:any={tabs:[split],activeTab:split,selectTab(){},emitTabsChanged(){}}
    const area=(node:any,target:any,weight=1):number=>node instanceof Container?node.children.reduce((sum,child,i)=>sum+area(child,target,weight*node.ratios[i]),0):node===target?weight:0
    activateWorkspacePanes(app,{...identity,root:'/empty'})
    assert.equal(area(split.root,file),0)
    assert.equal(area(split.root,ai),0)
    assert.equal(area(split.root,terminal),1)
    assert.equal(focused,terminal)
    assert.equal(workspaceHiddenPanes.has(file),true)
    assert.equal(split.getAllTabs().length,3)
    activateWorkspacePanes(app,identity)
    assert.ok(area(split.root,file)>0)
    assert.ok(area(split.root,ai)>0)
    assert.equal(workspaceHiddenPanes.has(file),false)
    assert.deepEqual(new Set(split.getAllTabs()),new Set([terminal,file,ai]))
})

test('workspace activation restores the displayed file and AI rather than the first opened pane',()=>{
    class Container {
        orientation='h';children:any[]=[];ratios:number[]=[]
        getAllTabs():any[]{return this.children.flatMap(child=>child instanceof Container?child.getAllTabs():[child])}
    }
    const workspace={kind:'local' as const,root:'/one'}
    const files=Array.from({length:3},()=>({arwFilePane:true,workspace,arwPaneLayout:'stacked'}))
    const ai=Array.from({length:3},()=>({profile:{options:{env:{ARW_WORKSPACE_ROOT:'/one',ARW_WORKSPACE_KIND:'local',ARW_PANE_LAYOUT:'stacked'}}}}))
    const terminal={}
    let focused:any=terminal
    const split:any={root:new Container(),getAllTabs(){return this.root.getAllTabs()},getFocusedTab:()=>focused,focus(tab:any){focused=tab},maximize(){},layout(){}}
    split.root.children=[terminal,...files,...ai];split.root.ratios=split.root.children.map(()=>1/7)
    const app:any={tabs:[split],activeTab:split,selectTab(){},emitTabsChanged(){}}
    const area=(node:any,target:any,weight=1):number=>node instanceof Container?node.children.reduce((sum,child,i)=>sum+area(child,target,weight*node.ratios[i]),0):node===target?weight:0
    for(const index of [1,0,2]){
        activateWorkspacePanes(app,workspace)
        selectStackedPane(split,'file',files[index],files)
        selectStackedPane(split,'ai',ai[index],ai)
        activateWorkspacePanes(app,{...workspace,root:'/empty'})
        activateWorkspacePanes(app,workspace)
        assert.equal(selectedStackedPane(split,'file',files),files[index])
        assert.equal(selectedStackedPane(split,'ai',ai),ai[index])
        assert.equal(focused,files[index])
        for(let i=0;i<3;i++){
            assert.equal(area(split.root,files[i])>0,i===index)
            assert.equal(area(split.root,ai[i])>0,i===index)
            assert.equal(stackedHiddenPanes.has(files[i]),i!==index)
        }
    }
})

test('launching an AI for a nested project selects its AI group without switching files',async()=>{
    const {selectPaneWorkspace,selectAiWorkspace,updateWorkspaceVisibility,workspaceHiddenPanes}=await import('../src/shared/workspace-pane-visibility')
    const root={kind:'remote' as const,root:'/work',host:'host',user:'alice',port:2222}
    const ai=(path:string,user='alice')=>({profile:{options:{env:{ARW_WORKSPACE_ROOT:path,ARW_WORKSPACE_KIND:'remote',ARW_WORKSPACE_HOST:'host',ARW_WORKSPACE_USER:user,ARW_WORKSPACE_PORT:'2222'}}}})
    const split={},file={arwFilePane:true,workspace:root},parent=ai('/work'),child=ai('/work/sub'),other=ai('/work/sub','bob')
    selectPaneWorkspace(split,root)
    selectAiWorkspace(split,child)
    updateWorkspaceVisibility(split,[file,parent,child,other])
    assert.deepEqual([file,parent,child,other].map(p=>workspaceHiddenPanes.has(p)),[false,true,false,true])
})

test('AI panes stay hidden without a selected workspace and return when one is selected',async()=>{
    const {setWorkspaceAiPanesSuppressed,selectPaneWorkspace,updateWorkspaceVisibility,workspaceHiddenPanes}=await import('../src/shared/workspace-pane-visibility')
    const workspace={kind:'local' as const,root:'/project'}
    const split={},terminal={},ai={profile:{options:{env:{ARW_WORKSPACE_ROOT:'/project',ARW_WORKSPACE_KIND:'local'}}}}
    setWorkspaceAiPanesSuppressed(split,true)
    updateWorkspaceVisibility(split,[terminal,ai])
    assert.equal(workspaceHiddenPanes.has(ai),true)
    selectPaneWorkspace(split,workspace)
    updateWorkspaceVisibility(split,[terminal,ai])
    assert.equal(workspaceHiddenPanes.has(ai),false)
})

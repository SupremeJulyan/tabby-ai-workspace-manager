import { registerPaneProportions, paneProportions } from '../src/shared/pane-proportions'
import test from 'node:test'
import assert from 'node:assert/strict'
import { openFilePane } from '../src/arw-tree/open-file-pane'
import { tileWorkspacePanes } from '../src/arw-ai-cli/tiling'

class Container {
    orientation='h';children:any[]=[];ratios:number[]=[]
    getAllTabs():any[]{return this.children.flatMap(child=>child instanceof Container?child.getAllTabs():[child])}
}

test('file grid occupies the upper sixty percent and preserves terminal instances below',()=>{
    const files=[{arwFilePane:true},{arwFilePane:true}],terminal={name:'main'}
    const split:any={root:new Container(),getAllTabs(){return this.root.getAllTabs()},getFocusedTab:()=>null,maximize(){},layout(){}}
    split.root.children=[terminal,...files]
    const app:any={activeTab:split,emitTabsChanged(){}}
    assert.equal(tileWorkspacePanes(app),true)
    assert.equal(split.root.orientation,'v')
    assert.deepEqual(split.root.ratios,[.6,.4])
    assert.deepEqual(split.root.children[0].getAllTabs(),files)
    assert.equal(split.root.children[1],terminal)
})

test('tiled file opening reuses the existing top-level split',async()=>{
    const terminal={},file={arwFilePane:true}
    const split:any={root:new Container(),getAllTabs(){return this.root.getAllTabs()},getFocusedTab:()=>file,focus(){},maximize(){},layout(){},async add(pane:any){this.root.children.push(pane)}}
    split.root.children=[terminal]
    const app:any={tabs:[split],activeTab:split,getParentTab:()=>null,wrapAndAddTab(){throw Error('Must not wrap a split again')},openNewTabRaw(){this.tabs.push(file);return file},removeTab(tab:any){this.tabs=this.tabs.filter((item:any)=>item!==tab)},selectTab(){},emitTabsChanged(){}}
    assert.equal(await openFilePane(app,{type:class {} as any},null,'tiled',{create:()=>file as any}),file)
    assert.deepEqual(app.tabs,[split])
    assert.deepEqual(split.getAllTabs(),[file,terminal])
})



test('four files tile above the full workspace terminal with AI on the right',()=>{
    const files=Array.from({length:4},()=>({arwFilePane:true})),terminal={name:'main'}
    const ai={profile:{options:{env:{ARW_WORKSPACE_ROOT:'/project'}}}}
    const split:any={root:new Container(),getAllTabs(){return this.root.getAllTabs()},getFocusedTab:()=>null,maximize(){},layout(){}}
    split.root.children=[terminal,...files,ai]
    const app:any={activeTab:split,emitTabsChanged(){}}
    assert.equal(tileWorkspacePanes(app),true)
    assert.equal(split.root.orientation,'h')
    const workspace=split.root.children[0]
    assert.equal(workspace.orientation,'v')
    assert.deepEqual(workspace.ratios,[.6,.4])
    assert.equal(workspace.children[1],terminal)
    const grid=workspace.children[0]
    assert.equal(grid.orientation,'v')
    assert.deepEqual(grid.children.map((row:any)=>row.children.length),[2,2])
    assert.deepEqual(grid.getAllTabs(),files)
    assert.deepEqual(split.root.children[1].getAllTabs(),[ai])
    assert.equal(new Set(split.getAllTabs()).size,6)
})

test('opening four files never publishes their host views as top-level tabs',async()=>{
    const terminal={name:'main'},attached=new Set(),created:any[]=[]
    const split:any={root:new Container(),getAllTabs(){return this.root.getAllTabs()},getFocusedTab:()=>null,focus(){},maximize(){},layout(){},async add(pane:any){attached.add(pane);this.root.children.push(pane)}}
    split.root.children=[terminal]
    const app:any={tabs:[split],activeTab:split,getParentTab:()=>split,openNewTabRaw(){throw Error('A top-level tab body could steal the file view')},removeTab(){throw Error('File views must not be removed from the top level')},selectTab(){},emitTabsChanged(){}}
    const tabs={create(){const file:any={arwFilePane:true};created.push(file);return file}}
    for(let index=0;index<4;index++)await openFilePane(app,{type:class {} as any},terminal,'tiled',tabs)
    assert.deepEqual(app.tabs,[split])
    assert.deepEqual(split.getAllTabs(),[...created,terminal])
    assert.equal(attached.size,4)
    assert.equal(split.root.children[1],terminal)
})

test('configured proportions are read dynamically for workspace splits',()=>{
    const terminal={},file={arwFilePane:true},ai={profile:{options:{env:{ARW_WORKSPACE_ROOT:'/project'}}}}
    const split:any={root:new Container(),getAllTabs(){return this.root.getAllTabs()},getFocusedTab:()=>null,maximize(){},layout(){}}
    split.root.children=[terminal,file,ai]
    const app:any={activeTab:split,emitTabsChanged(){}}
    let settings={workspaceWidth:65,fileHeight:75}
    const unregister=registerPaneProportions(app,()=>settings)
    try{
        tileWorkspacePanes(app)
        assert.deepEqual(split.root.ratios,[.65,.35])
        assert.deepEqual(split.root.children[0].ratios,[.75,.25])
        settings={workspaceWidth:40,fileHeight:55}
        tileWorkspacePanes(app)
        assert.deepEqual(split.root.ratios,[.4,.6])
        assert.deepEqual(split.root.children[0].ratios,[.55,.45])
    }finally{unregister()}
    tileWorkspacePanes(app)
    assert.deepEqual(split.root.ratios,[.5,.5])
})

test('invalid proportions fall back to usable complementary defaults',()=>{
    for(const value of [undefined,null,NaN,0,100,-1,Infinity,'60',33.3]){
        assert.deepEqual(paneProportions({workspaceWidth:value,fileHeight:value}),{workspaceWidth:50,aiWidth:50,fileHeight:60,terminalHeight:40})
    }
    assert.deepEqual(paneProportions({workspaceWidth:1,fileHeight:99}),{workspaceWidth:1,aiWidth:99,fileHeight:99,terminalHeight:1})
})


test('opening and reopening remote files keeps the active AI session and hides unrelated sessions',async()=>{
    const {selectPaneWorkspace,workspaceHiddenPanes}=await import('../src/shared/workspace-pane-visibility')
    const oldWorkspace={kind:'remote' as const,root:'/saved',host:'server',port:2222,user:'alice'}
    const temporary={...oldWorkspace,root:'/unsaved/subdirectory'}
    class FilePane {
        arwFilePane=true;arwPaneLayout='stacked';filePath='note.txt'
        constructor(public workspace:any){}
    }
    const terminal={},oldFile=new FilePane(oldWorkspace)
    const ai=(root:string)=>({profile:{options:{env:{ARW_WORKSPACE_KIND:'remote',ARW_WORKSPACE_ROOT:root,
        ARW_WORKSPACE_HOST:'server',ARW_WORKSPACE_PORT:'2222',ARW_WORKSPACE_USER:'alice'}}}})
    const active=ai(oldWorkspace.root),inactive=ai('/other')
    let focused:any=terminal,created=0
    const split:any={root:new Container(),getAllTabs(){return this.root.getAllTabs()},getFocusedTab:()=>focused,
        focus(pane:any){focused=pane},maximize(){},layout(){},async add(pane:any){this.root.children.push(pane)}}
    split.root.children=[terminal,oldFile,active,inactive]
    const app:any={tabs:[split],activeTab:split,getParentTab:()=>split,selectTab(){},emitTabsChanged(){}}
    const tabs={create(){created++;return new FilePane(temporary) as any}}
    selectPaneWorkspace(split,oldWorkspace)
    const params:any={type:FilePane,inputs:{workspace:temporary,filePath:'note.txt'}}
    const file=await openFilePane(app,params,terminal,'stacked',tabs)
    assert.equal(workspaceHiddenPanes.has(file),false)
    assert.equal(workspaceHiddenPanes.has(oldFile),true)
    assert.equal(workspaceHiddenPanes.has(active),false)
    assert.equal(workspaceHiddenPanes.has(inactive),true)
    assert.equal(focused,file)
    assert.equal(file.workspace.root,'/unsaved/subdirectory')
    assert.equal(oldWorkspace.root,'/saved','the original workspace remains unchanged')
    selectPaneWorkspace(split,oldWorkspace)
    tileWorkspacePanes(app,split,true)
    assert.equal(workspaceHiddenPanes.has(file),true)
    const reopened=await openFilePane(app,params,terminal,'stacked',tabs)
    assert.equal(reopened,file)
    assert.equal(created,1,'reopening reuses the same file pane')
    assert.equal(workspaceHiddenPanes.has(file),false)
    assert.equal(workspaceHiddenPanes.has(oldFile),true)
    assert.equal(workspaceHiddenPanes.has(active),false)
    assert.equal(workspaceHiddenPanes.has(inactive),true)
    assert.equal(focused,file)
})

test('opening a file from a workspace subdirectory keeps the saved workspace AI pane visible',async()=>{
    const {workspaceHiddenPanes}=await import('../src/shared/workspace-pane-visibility')
    const rootWorkspace:any={kind:'local',root:'/project',host:'localhost'}
    const childWorkspace:any={kind:'local',root:'/project/sub',host:'localhost'}
    const terminal={},ai={profile:{options:{env:{ARW_WORKSPACE_ROOT:'/project',ARW_WORKSPACE_KIND:'local'}}}}
    class FilePane { arwFilePane=true; workspace:any; filePath='note.txt'; constructor(workspace:any){this.workspace=workspace} }
    let focused:any=terminal
    const split:any={root:new Container(),getAllTabs(){return this.root.getAllTabs()},getFocusedTab:()=>focused,focus(pane:any){focused=pane},maximize(){},layout(){},async add(pane:any){this.root.children.push(pane)}}
    split.root.children=[terminal,ai]
    const app:any={tabs:[split],activeTab:split,getParentTab:()=>split,selectTab(){},emitTabsChanged(){}}
    const tabs={create(){return new FilePane(childWorkspace) as any}}
    const file=await openFilePane(app,{type:FilePane as any,inputs:{workspace:childWorkspace,filePath:'note.txt'}},terminal,'tiled',tabs)
    assert.ok(file)
    assert.equal(workspaceHiddenPanes.has(file),false)
    assert.equal(workspaceHiddenPanes.has(ai),false)
    assert.ok(split.getAllTabs().includes(ai))
    assert.ok(split.root.getAllTabs().includes(ai))
    assert.equal(rootWorkspace.root,'/project')
})

test('workspace switching hides the old terminal without waiting for theme transitions',async()=>{
    const {Window}=await import('happy-dom')
    const {selectWorkspaceTerminal}=await import('../src/shared/workspace-pane-visibility')
    const window=new Window()
    try{
        const document=window.document
        const panes=['one','two'].map(arwProjectWorkspaceId=>({
            profile:{options:{arwProjectWorkspaceId}},hostView:{rootNodes:[document.body.appendChild(document.createElement('div'))]},
        }))
        const split:any={root:new Container(),getAllTabs(){return this.root.getAllTabs()},getFocusedTab:()=>null,maximize(){},layout(){}}
        split.root.children=panes
        const app:any={activeTab:split,emitTabsChanged(){}}
        for(const active of [0,1,0]){
            selectWorkspaceTerminal(split,panes[active])
            tileWorkspacePanes(app)
            const hidden=window.getComputedStyle(panes[1-active].hostView.rootNodes[0])
            assert.equal(hidden.visibility,'hidden')
            assert.equal(hidden.transition,'none')
            assert.equal(panes[active].hostView.rootNodes[0].classList.contains('arw-hidden-main-terminal'),false)
        }
    }finally{await window.happyDOM.close()}
})

test('closing the last visible tile preserves collapsed siblings even with other workspaces hidden',async()=>{
    const {selectPaneWorkspace,workspaceHiddenPanes}=await import('../src/shared/workspace-pane-visibility')
    const {collapsedAiPanes}=await import('../src/arw-ai-cli/collapsed-panes')
    const workspace={kind:'local' as const,root:'/one'}
    const ai=(root:string)=>({profile:{options:{env:{ARW_WORKSPACE_ROOT:root}}}})
    const file={arwFilePane:true,workspace,content:'draft'},session=ai('/one'),other=ai('/two'),terminal={}
    const hiddenFile={arwFilePane:true,workspace:{...workspace,root:'/two'}}
    const split:any={root:new Container(),getAllTabs(){return this.root.getAllTabs()},getFocusedTab:()=>terminal,focus(){},maximize(){},layout(){}}
    const panes=[terminal,file,session,other,hiddenFile]
    split.root.children=[...panes]
    const app:any={activeTab:split,emitTabsChanged(){}}
    selectPaneWorkspace(split,workspace)
    collapsedAiPanes.add(file);collapsedAiPanes.add(session)
    tileWorkspacePanes(app,split,true)
    assert.deepEqual(new Set(split.getAllTabs()),new Set(panes))
    for(const pane of [session,file])assert.equal(collapsedAiPanes.has(pane),false)
    for(const pane of [other,hiddenFile])assert.equal(workspaceHiddenPanes.has(pane),true)
})

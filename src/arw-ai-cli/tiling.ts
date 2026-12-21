import { smallScreenEnabled, selectedScreenLayer, visibleInLayer } from '../shared/small-screen'
import { updateWorkspaceVisibility, workspaceHiddenPanes, workspaceTerminalId } from '../shared/workspace-pane-visibility'
import { workspacePaneProportions } from '../shared/pane-proportions'
import { stackedGroup, stackedHiddenPanes, selectedStackedPane, selectStackedPane } from '../shared/pane-layout'
import type { WorkspacePaneKind } from '../shared/pane-kind'
import { collapsedAiPanes, orderedAiPanes } from './collapsed-panes'
import { orderedFilePanes } from './collapsed-panes'
import { isAiPane, isFilePane } from '../shared/pane-kind'
import type { AppService, BaseTabComponent, SplitContainer, SplitTabComponent } from 'tabby-core'
import type { BaseTerminalTabComponent } from 'tabby-terminal'
import { take, takeUntil } from 'rxjs'
import { logOperation } from '../services/operation-log'

const terminalStackStyles=new WeakSet<Document>()
const pendingTerminalPaint=new WeakSet<BaseTabComponent>()

function terminalHost(tab:BaseTabComponent):HTMLElement|undefined {
    const view=tab.viewContainerEmbeddedRef??tab.hostView as {rootNodes?:HTMLElement[]}
    return view?.rootNodes?.find((node:HTMLElement)=>node.nodeType===1) as HTMLElement|undefined
}

function refreshSelectedTerminal(app:AppService,split:SplitTabComponent,tab:BaseTabComponent):void {
    const terminal=tab as BaseTerminalTabComponent<any>
    const host=terminalHost(tab),window=host?.ownerDocument.defaultView
    if(!host||!window||pendingTerminalPaint.has(tab))return
    pendingTerminalPaint.add(tab)
    window.requestAnimationFrame(()=>{
        pendingTerminalPaint.delete(tab)
        if(app.activeTab!==split||!host.isConnected||workspaceHiddenPanes.has(tab))return
        if(!host.clientWidth||!host.clientHeight)return
        const frontend=terminal.frontend
        if(!frontend)return
        const xtermFrontend=frontend as unknown as {resizeHandler?:()=>void}
        try{
            // Tabby's xterm frontend uses this handler to fit and repaint without input.
            if(xtermFrontend.resizeHandler)xtermFrontend.resizeHandler()
            else frontend.configure(terminal.profile)
        }catch(error){logOperation('刷新工作区终端显示',{error:String(error)})}
    })
}

function updateStackedTerminalHost(tab:BaseTabComponent,hidden:boolean,bounds?:CSSStyleDeclaration):void {
    const host=terminalHost(tab)
    if(!host)return
    const document=host.ownerDocument
    if(hidden&&!terminalStackStyles.has(document)){
        const style=document.createElement('style')
        // Hide immediately despite theme transitions, keeping xterm measurable at zero split width.
        style.textContent='.arw-hidden-main-terminal{transition:none!important;visibility:hidden!important;pointer-events:none!important;left:0!important;width:var(--arw-main-width,100%)!important;height:var(--arw-main-height,100%)!important}'
        document.head.appendChild(style)
        terminalStackStyles.add(document)
    }
    if(hidden&&bounds&&parseFloat(bounds.width)>0&&parseFloat(bounds.height)>0){
        host.style.setProperty('--arw-main-width',bounds.width)
        host.style.setProperty('--arw-main-height',bounds.height)
    }
    host.classList.toggle('arw-hidden-main-terminal',hidden)
}

/** Rebuild workspace containers only; terminal sessions and file instances remain intact. */
export function tileWorkspacePanes(app:AppService,target?:SplitTabComponent,allowSingle=false,focusTarget?:BaseTabComponent):boolean {
    const active=target??app.activeTab
    if(!active)return false
    const split=('getAllTabs' in active?active:app.getParentTab(active)) as SplitTabComponent|null
    if(!split?.root||typeof split.layout!=='function')return false
    const tabs=split.getAllTabs()
    updateWorkspaceVisibility(split,tabs)
    for(const tab of tabs){
        if(!isAiPane(tab)&&!isFilePane(tab))updateStackedTerminalHost(tab,workspaceHiddenPanes.has(tab))
    }
    const hidden=tabs.filter(tab=>workspaceHiddenPanes.has(tab))
    const ai=orderedAiPanes(split,tabs.filter(tab=>isAiPane(tab)&&!workspaceHiddenPanes.has(tab)))
    const allFiles=orderedFilePanes(split,tabs.filter(isFilePane))
    const files=allFiles.filter(tab=>!workspaceHiddenPanes.has(tab))
    if(!smallScreenEnabled(app)&&!hidden.length&&files.length===0&&ai.length<(allowSingle?1:2))return false
    const Constructor=split.root.constructor as new()=>SplitContainer,managed=new Set<BaseTabComponent>([...ai,...files,...hidden])
    const container=(orientation:'h'|'v',children:(BaseTabComponent|SplitContainer)[],ratios=children.map(()=>1/children.length))=>{
        const result=new Constructor();result.orientation=orientation;result.children=children;result.ratios=ratios;return result
    }
    const keepOthers=(node:BaseTabComponent|SplitContainer):BaseTabComponent|SplitContainer|undefined=>{
        if(!(node instanceof Constructor))return managed.has(node as BaseTabComponent)?undefined:node
        const kept=node.children.map((child,index)=>({node:keepOthers(child),ratio:node.ratios[index]??1})).filter(item=>item.node!==undefined)
        if(!kept.length)return
        if(kept.length===1)return kept[0].node
        const total=kept.reduce((sum,item)=>sum+item.ratio,0)
        return container(node.orientation,kept.map(item=>item.node!),kept.map(item=>total>0?item.ratio/total:1/kept.length))
    }
    const paneGrid=(panes:BaseTabComponent[],kind:WorkspacePaneKind)=>{
        if(panes.length&&stackedGroup(panes)){
            const selected=selectedStackedPane(split,kind,panes)??panes[0]
            selectStackedPane(split,kind,selected,panes)
            for(const pane of panes){
                collapsedAiPanes.delete(pane)
                if(pane===selected)stackedHiddenPanes.delete(pane)
                else stackedHiddenPanes.add(pane)
            }
            return container('h',panes,panes.map(pane=>pane===selected?1:0))
        }
        for(const pane of panes)stackedHiddenPanes.delete(pane)
        // Closing the last expanded pane must not remove its collapsed siblings
        // from the split. Only the current workspace's panes are in this group.
        if(panes.length&&panes.every(tab=>collapsedAiPanes.has(tab)))collapsedAiPanes.delete(panes[0])
        const visible=panes.filter(tab=>!collapsedAiPanes.has(tab)),hidden=panes.filter(tab=>collapsedAiPanes.has(tab))
        if(!visible.length)return
        const columns=Math.ceil(Math.sqrt(visible.length)),rows:SplitContainer[]=[]
        for(let index=0;index<visible.length;index+=columns)rows.push(container('h',visible.slice(index,index+columns)))
        const visibleGrid=container('v',rows)
        return hidden.length?container('h',[visibleGrid,...hidden],[1,...hidden.map(()=>0)]):visibleGrid
    }
    const fileGrid=paneGrid(files,'file'),aiGrid=paneGrid(ai,'ai'),others=keepOthers(split.root)
    const proportions=workspacePaneProportions(app)
    const workspace=fileGrid&&others?container('v',[fileGrid,others],[proportions.fileHeight/100,proportions.terminalHeight/100]):fileGrid??others
    let root=workspace&&aiGrid?container('h',[workspace,aiGrid],[proportions.workspaceWidth/100,proportions.aiWidth/100]):workspace??aiGrid
    if(smallScreenEnabled(app)){
        const layer=selectedScreenLayer(split)
        const groups=[{node:fileGrid,layer:'files'},{node:others,layer:'terminal'},{node:aiGrid,layer:'ai'}].filter(item=>item.node)
        // Keep a finite fallback ratio for empty layers; the controller hides their hosts.
        const hasLayer=groups.some(item=>item.layer===layer)
        root=container('h',groups.map(item=>item.node!),groups.map((item,index)=>item.layer===layer||(!hasLayer&&index===0)?1:0))
    }
    if(root&&hidden.length)root=container('h',[root,...hidden],[1,...hidden.map(()=>0)])
    if(!root)return false
    const focused=split.getFocusedTab()
    split.root=root instanceof Constructor?root:container('h',[root])
    split.maximize(null)
    const stackedFiles=stackedGroup(files.length?files:allFiles)
    const selectedFile=stackedFiles?selectedStackedPane(split,'file',files):undefined
    const keepFiles=new Set<BaseTabComponent>()
    if(selectedFile){
        const index=files.indexOf(selectedFile)
        for(const delta of [-1,0,1])keepFiles.add(files[(index+delta+files.length)%files.length])
    }
    for(const file of allFiles){
        const pane=file as BaseTabComponent&{setFileContentRetained?:(retained:boolean)=>void}
        pane.setFileContentRetained?.(!stackedFiles||keepFiles.has(file))
    }
    const main=focusTarget??tabs.find(tab=>!isAiPane(tab)&&!isFilePane(tab)&&!workspaceHiddenPanes.has(tab))
    const bounds=main&&terminalHost(main)?.style
    for(const tab of hidden){
        if(!isAiPane(tab)&&!isFilePane(tab))updateStackedTerminalHost(tab,true,bounds)
    }
    if(smallScreenEnabled(app)&&app.activeTab===split&&selectedScreenLayer(split)!=='terminal'){
        // Workspace changes select a shell for routing, but keyboard focus belongs to the visible layer.
        const layer=selectedScreenLayer(split)
        if(!focused||!visibleInLayer(focused,layer)){
            const target=tabs.find(tab=>visibleInLayer(tab,layer))
            if(target)split.focus(target)
        }
    }else if(focusTarget&&app.activeTab===split){
        split.focus(focusTarget)
        refreshSelectedTerminal(app,split,focusTarget)
        const terminal=focusTarget as BaseTerminalTabComponent<any>
        if(!terminal.frontendIsReady&&terminal.frontendReady$){
            terminal.frontendReady$.pipe(take(1),takeUntil(terminal.destroyed$))
                .subscribe(()=>refreshSelectedTerminal(app,split,focusTarget))
        }
    }
    else if(focused&&(app.activeTab===split||app.activeTab===focused)){
        const replacement=isFilePane(focused)?files.find(tab=>!collapsedAiPanes.has(tab)):isAiPane(focused)?ai.find(tab=>!collapsedAiPanes.has(tab)):focused
        const stackedReplacement=isFilePane(focused)?selectedStackedPane(split,'file',files):isAiPane(focused)?selectedStackedPane(split,'ai',ai):focused
        const fallback=tabs.find(tab=>!isAiPane(tab)&&!isFilePane(tab)&&!workspaceHiddenPanes.has(tab))??files[0]??ai[0]
        if(workspaceHiddenPanes.has(focused)){if(fallback)split.focus(fallback)}
        else split.focus(stackedHiddenPanes.has(focused)?stackedReplacement??focused:collapsedAiPanes.has(focused)?replacement??focused:focused)
    }
    app.emitTabsChanged()
    return true
}

/** Backwards-compatible entry point for callers that only arrange AI panes. */
export function tileAiTerminals(app:AppService,target?:SplitTabComponent,allowSingle=false):boolean {
    return tileWorkspacePanes(app,target,allowSingle)
}


/** Reflow on pane membership changes, never on focus changes or manual resizing. */
export class AutomaticAiTiling {
    private snapshots=new Map<SplitTabComponent,{tabs:BaseTabComponent[];aiCount:number;fileCount:number}>()
    private timer?:ReturnType<typeof setTimeout>
    private arranging=false
    private subscription:{unsubscribe():void}
    constructor(private app:AppService,private onError:(error:unknown)=>void){
        this.subscription=app.tabsChanged$.subscribe(()=>this.schedule())
        this.schedule()
    }
    private schedule():void {
        if(this.timer!==undefined||this.arranging)return
        this.timer=setTimeout(()=>{this.timer=undefined;this.arrange()},0)
    }
    private arrange():void {
        this.arranging=true
        try{
            for(const split of this.snapshots.keys())if(!this.app.tabs.includes(split))this.snapshots.delete(split)
            for(const top of this.app.tabs){
                if(!('getAllTabs' in top)||!('root' in top))continue
                const split=top as SplitTabComponent,tabs=split.getAllTabs(),previous=this.snapshots.get(split)
                if(previous&&previous.tabs.length===tabs.length&&previous.tabs.every((tab,index)=>tab===tabs[index]))continue
                const aiCount=tabs.filter(isAiPane).length,fileCount=tabs.filter(isFilePane).length
                if(tabs.some(workspaceTerminalId)||fileCount>0||aiCount>=2||(aiCount===1&&(previous?.aiCount??0)>=2)||(fileCount===0&&(previous?.fileCount??0)>0))tileWorkspacePanes(this.app,split,true)
                this.snapshots.set(split,{tabs:split.getAllTabs(),aiCount,fileCount})
            }
        }catch(error){this.onError(error)}finally{this.arranging=false}
    }
    dispose():void {this.subscription.unsubscribe();clearTimeout(this.timer);this.snapshots.clear()}
}

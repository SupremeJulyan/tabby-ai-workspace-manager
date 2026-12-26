import { isAiPane, isFilePane, paneMatchesWorkspace, samePaneWorkspace, paneWorkspace, type WorkspacePaneIdentity } from './pane-kind'

const aiWorkspaces=new WeakMap<object,WorkspacePaneIdentity>()
const fileWorkspaces=new WeakMap<object,WorkspacePaneIdentity>()
const selectedTerminals=new WeakMap<object,object>()
const aiPaneSuppressedSplits=new WeakSet<object>()
export const workspaceHiddenPanes=new WeakSet<object>()

export function setWorkspaceAiPanesSuppressed(split:object,suppressed:boolean):boolean {
    const current=aiPaneSuppressedSplits.has(split)
    if(current===suppressed)return false
    if(suppressed)aiPaneSuppressedSplits.add(split)
    else aiPaneSuppressedSplits.delete(split)
    return true
}

export function workspaceTerminalId(pane:unknown):string|undefined {
    const options=(pane as {profile?:{options?:{arwProjectWorkspaceId?:string;__getValue?:(key:string)=>unknown}}})?.profile?.options
    const id=options?.arwProjectWorkspaceId??options?.__getValue?.('arwProjectWorkspaceId')
    return typeof id==='string'&&id?id:undefined
}

export function selectWorkspaceTerminal(split:object,terminal:object):void {
    selectedTerminals.set(split,terminal)
}

export function selectedWorkspaceTerminal(split:object):object|undefined {
    return selectedTerminals.get(split)
}

export function selectPaneWorkspace(split:object,workspace:WorkspacePaneIdentity):boolean {
    const changed=setWorkspaceAiPanesSuppressed(split,false)||
        !samePaneWorkspace(aiWorkspaces.get(split),workspace)||
        !samePaneWorkspace(fileWorkspaces.get(split),workspace)
    aiWorkspaces.set(split,workspace)
    fileWorkspaces.set(split,workspace)
    return changed
}

// Opening a pane changes only its own group. Explicit workspace switches select both.
export function selectFileWorkspace(split:object,pane:object):void {
    const identity=paneWorkspace(pane)
    if(identity)fileWorkspaces.set(split,identity)
}

export function selectAiWorkspace(split:object,pane:object):void {
    const identity=paneWorkspace(pane)
    if(identity)aiWorkspaces.set(split,identity)
}

/** Keep inactive panes in the split for recovery and running terminal sessions. */
export function updateWorkspaceVisibility(split:object,panes:object[]):void {
    const aiWorkspace=aiWorkspaces.get(split)
    const fileWorkspace=fileWorkspaces.get(split)
    const suppressAi=aiPaneSuppressedSplits.has(split)
    const managed=panes.filter(workspaceTerminalId)
    const selected=selectedTerminals.get(split)
    const anchor=panes.find(pane=>!workspaceTerminalId(pane)&&!isAiPane(pane)&&!isFilePane(pane))
    const terminal=selected&&panes.includes(selected)?selected:anchor??managed[0]
    for(const pane of panes){
        const hiddenTerminal=managed.length>0&&pane!==terminal&&(workspaceTerminalId(pane)||pane===anchor)
        const workspace=isAiPane(pane)?aiWorkspace:isFilePane(pane)?fileWorkspace:undefined
        if(hiddenTerminal||(suppressAi&&isAiPane(pane))||(workspace&&!paneMatchesWorkspace(pane,workspace)))workspaceHiddenPanes.add(pane)
        else workspaceHiddenPanes.delete(pane)
    }
}

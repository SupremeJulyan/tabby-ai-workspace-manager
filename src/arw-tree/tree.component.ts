import type { SSHProfile } from 'tabby-ssh'
import { terminalLocalWorkspace } from '../adapters/wsl-workspace'
import { isMsysTerminal } from '../shared/msys-directory'
import { isWslTerminal, resolveTerminalWorkspacePath, terminalWorkspaceDisplayPath } from '../shared/wsl-directory'
import { checkFileReadSize } from '../shared/file-size-policy'
import { limitConcurrency } from '../shared/concurrency'
import { rememberWorkspace, restoredWorkspaceProfile, workspaceRecoveryState } from '../shared/workspace-recovery'
import { logOperation } from '../services/operation-log'
import { isTerminalCommandMode, setTerminalCommandMode, terminalCommandTarget } from '../shared/terminal-command'
import { openFilePane } from './open-file-pane'
import { highlightPane } from '../shared/highlight-pane'
import { FileSelection } from './file-selection'
import { topLevelItems, moveWorkspaceItem, deleteWorkspaceItem, renamedPath, createWorkspaceItem } from './workspace-file-actions'
import { copyWorkspaceItem, clearWorkspaceClipboard, copiedWorkspaceItem, pasteWorkspaceItem, canPasteWorkspaceItem } from './workspace-copy'
import { t } from '../shared/i18n'
import { AfterViewInit, ChangeDetectorRef, Component, OnDestroy } from '@angular/core'
import { AppService, ConfigService, NotificationsService, PlatformService, ProfilesService, SplitTabComponent, TabsService } from 'tabby-core'
import { BaseTerminalTabComponent } from 'tabby-terminal'
import { Subscription } from 'rxjs'
import { resolve, posix, relative, isAbsolute, sep } from 'node:path'
import { WorkspaceFile, Workspace, localWorkspace } from './workspace'
import { RemoteGit, GitChange, isGitConflict, parseGitStatus } from './git/remote-git'
import { readBackgroundGit } from './git/background-git'
import { workspaceGit } from './git/workspace-git'
import { workspacePath, parentWorkspacePath } from '../shared/workspace-path'
import { discoverGitRepositories } from './git/git-discovery'
import { RemoteShell } from '../shared/shell-integration'
import { WorkspaceRegistry, WorkspaceSelection } from '../services/workspace-registry.service'
import { ForwardingService } from '../arw-cli/forwarding.service'
import { GitTasksService } from '../services/git-tasks.service'
import { AiLauncherService } from '../arw-ai-cli/launcher.service'
import { remoteWorkspace } from '../adapters/remote-workspace'
import { localFilePaths, uploadLocalItems } from './local-upload'
import { downloadSftpItem } from '../adapters/sftp-download'
import { isSshTab, SSHTabComponent, SSHSession } from '../adapters/ssh-compat'
import { ArwPreviewComponent } from './preview.component'
import { previewKind } from './preview/model'
import { ArwEditorComponent } from './editor.component'
import { refreshOpenedWorkspaceFiles } from '../services/opened-files.service'
import { workspaceNames } from '../shared/workspace-name'
import { activateWorkspacePanes } from '../shared/activate-workspace-panes'
import type { AiSession } from '../arw-ai-cli/ai-sessions'
import { selectPaneWorkspace, setWorkspaceAiPanesSuppressed, workspaceTerminalId } from '../shared/workspace-pane-visibility'
import { tileWorkspacePanes } from '../arw-ai-cli/tiling'
import { wslDirectoryArguments } from '../shared/wsl-launch-directory'
import { fileWorkspaceToken } from './file-recovery'
import { ArwProject, ProjectStore } from './project.store'
import { aiDisplayName, aiName, configuredAiCommands } from '../arw-ai-cli/ai-command'

import { TREE_TEMPLATE, TREE_STYLES } from './tree.view'
import { addedFilePatch, commitFileDiffs, CommitFileDiff } from './git/diff-model'
import { agentActivity, AgentActivity, activityScope } from '../arw-cli/agent-activity'
import { initializeRemoteGit, setupLocalGit, validateGitIdentity, cloneDirectory } from './git/git-bootstrap'
import { redactSensitiveText } from '../shared/redact'
import { shellQuote } from '../shared/shell-quote'
import { GitBranch, GitCommit } from './git/git-history'
import { GitSyncState, readGitSyncState, readCommitSyncHistory, syncStateLabel } from './git/git-sync-state'
import { describeGitOperationError } from './git/git-error'
import { LocalGitSyncAction, syncLocalGit } from './git/local-git-sync'

interface GitRepositoryView { workspace:Workspace; name:string; root:string; expanded:boolean; watchedStatus?:string; groups:Array<{title:string;staged:boolean;conflict?:boolean;changes:GitChange[]}>; error:string; count:number; loading:boolean; busy?:boolean; message?:string; relayProgress?:string; syncState?:GitSyncState; syncError?:string; pushedCommits?:Set<string>; pulledCommits?:Set<string>;
    commitDetails?:Map<string,{expanded:boolean;loading:boolean;files:CommitFileDiff[]}>; branch:string; branches:GitBranch[]; commits:GitCommit[]; inspector:string; inspectorLoading:boolean; inspectorError:string; inspectorPending?:boolean; inspectorVersion?:number; relayCancel?:()=>void }
interface GitScanCache {root:string;context:string;repositories:GitRepositoryView[];complete:boolean;notice:string}
interface TabState {
    directoryPending:boolean;
    gitScanCache:Map<string,GitScanCache>;
    catalog?:Workspace;
    browserWorkspace?:Workspace;
    nodes:TreeNode[];
    relativePath:string;
    activeProject:string;
    filterText:string;
    directoryDraft:string|null;
    directoryCandidates:string[];
    directoryCandidateIndex:number;
    directoryInputScroll:number;
    directoryCaretAtEnd:boolean;
    directoryListings:Map<string,{expires:number;files:Promise<WorkspaceFile[]>}>;
    mode:'files'|'git'|'activity';
    projectsExpanded:boolean;
    commitMessages:Map<string,string>;
    gitNoticeByRoot:Map<string,{error:string;message?:string}>;
    repositories:GitRepositoryView[];
    gitGroups:Array<{title:string;staged:boolean;changes:GitChange[]}>;
    gitWorkspace?:Workspace;
    gitNotice:string;
    gitScanCompleted:boolean;
    gitScope?:string;
    error:string;
    activityCategory:string;
    activityStatus:string;
    gitSetupMode:'init'|'clone'|null;
    gitSetupName:string;
    gitSetupEmail:string;
    gitSetupUrl:string;
    gitSetupDirectory:string;
    gitSetupRoot:string;
    gitSetupError:string;
    gitSetupProgress:string;
    terminalShell:RemoteShell;
    collapsed:Map<string,boolean>;
    viewScroll:{savedWorkspaces:number;browser:number;footer:number};
}
interface TreeNode extends WorkspaceFile { depth: number; expanded?: boolean; loading?: boolean }
@Component({
    selector: 'arw-tree',
    template: TREE_TEMPLATE,
    styles: [TREE_STYLES],
})
export class ArwTreeComponent implements AfterViewInit, OnDestroy {
    readonly fileSelection=new FileSelection()
    fileActionBusy=false
    fileProgress=''
    private transferProgress:import('../adapters/sftp-copy').StartTransfer=(direction,name,size)=>{
        let bytes=0
        const advance=(count:number)=>{
            bytes+=count
            this.fileProgress=(direction==='read'?t('下载'):t('上传'))+' '+name+' · '+(size?Math.floor(bytes*100/size)+'%':bytes+' B')
            this.render()
        }
        advance(0)
        return {advance,finish:()=>{},isCancelled:()=>false}
    }
    renamingPath:string|null=null
    renameValue=''
    creatingItem?:{workspace:Workspace;directory:string;isDirectory:boolean;version:number}
    createName=''
    beginCreate(workspace:Workspace,directory:string,isDirectory:boolean):void {
        if(this.fileActionBusy)return
        this.cancelRename()
        this.creatingItem={workspace,directory,isDirectory,version:this.version};this.createName='';this.render()
        setTimeout(()=>document.querySelector<HTMLInputElement>('.arw-tree-host .file-create-input')?.focus(),0)
    }
    cancelCreate():void {if(this.fileActionBusy)return;this.creatingItem=undefined;this.render()}
    async finishCreate():Promise<void> {
        const item=this.creatingItem
        if(!item||this.fileActionBusy)return
        if(item.version!==this.version||item.workspace!==(this.browserWorkspace??this.selection?.workspace)){this.cancelCreate();return}
        this.fileActionBusy=true;this.error='';this.render()
        try{
            await createWorkspaceItem(item.workspace,item.directory,this.createName,item.isDirectory)
            this.creatingItem=undefined
            if(item.version===this.version)await this.refreshFiles({preserveError:true})
        }catch(error){this.error=String(error)}
        finally{this.fileActionBusy=false;this.render()}
    }
    private createMenuItems(workspace:Workspace,directory:string) {
        const items=[false,true].map(isDirectory=>({label:isDirectory?t('新建文件夹'):t('新建文件'),enabled:!this.fileActionBusy,click:()=>this.beginCreate(workspace,directory,isDirectory)}))
        return items
    }
    uploadDialog?: {
        owner?:object
        workspace:Workspace; paths:string[]; accounts:Map<string,{session?:SSHSession;connect?:()=>Promise<SSHSession>}>; account:string; connecting:boolean
        directory:string; candidates:string[]; revision:number; error:string
        pendingTabs?:number; pendingInput?:HTMLInputElement; loading?:boolean; loaded?:boolean
    }
    get visibleUploadDialog() {
        const dialog=this.uploadDialog
        if(!dialog||dialog.owner!==this.activeTab||this.selection?.workspace?.kind!=='local'||this.selection.remote||this.terminalMode)return
        const current=this.browserWorkspace??this.selection.workspace
        if(current.kind==='local'&&current.root===dialog.workspace.root&&current.executionEnvironment===dialog.workspace.executionEnvironment)return dialog
    }
    private completionTimer?:ReturnType<typeof setTimeout>
    openUpload(workspace:Workspace,nodes:TreeNode[]):void {
        if(workspace.kind!=='local'||workspace!==(this.browserWorkspace??this.selection?.workspace)||this.selection?.remote||this.terminalMode)return
        const accounts:NonNullable<typeof this.uploadDialog>['accounts']=new Map()
        for(const tab of this.registry.connectedSshTabs??[]){
            const session=tab.sshSession
            if(!session?.open)continue
            const {host,port,user}=session.profile.options
            const key=host+(port&&port!==22?':'+port:'')+' — '+(session.authUsername||user||tab.profile.name)
            accounts.set(key,{session})
        }
        const paths=topLevelItems(workspace,nodes.map(node=>node.path))
        this.uploadDialog={owner:this.activeTab,workspace,paths,accounts,account:'',directory:'/',candidates:[],revision:0,error:'',connecting:false}
        this.render()
        void this.loadUploadProfiles(accounts).catch(error=>this.notifications.error(t('上传失败'),String(error)))
    }
    private async loadUploadProfiles(accounts:NonNullable<typeof this.uploadDialog>['accounts']):Promise<void>{
        const profiles=this.profiles
        if(!profiles?.getProfiles)return
        const saved=await profiles.getProfiles({includeBuiltin:true,clone:true})
        if(this.uploadDialog?.accounts!==accounts)return
        for(const profile of saved){
            if(profile.type!=='ssh'||profile.isTemplate||!profile.id||this.config?.store.profileBlacklist?.includes(profile.id))continue
            const {host,port,user}=profiles.getConfigProxyForProfile<SSHProfile>(profile).options
            if(!host)continue
            const key=host+(port&&port!==22?':'+port:'')+' — '+(user||t('登录时询问'))
            if(accounts.has(key))continue
            accounts.set(key,{connect:async()=>{
                const origin=this.app.activeTab
                const opened=await profiles.openNewTabForProfile(profile)
                const tab=(opened as SplitTabComponent|null)?.getFocusedTab?.()??opened
                if(!tab||!isSshTab(tab))throw new Error(t('无法创建工作区终端'))
                for(let attempt=0;attempt<300&&this.uploadDialog?.accounts===accounts;attempt++){
                    if(tab.sshSession?.open){
                        // Authentication opens an SSH tab. Return only if the user is still there.
                        const active=this.app.activeTab
                        if(origin&&this.app.tabs.includes(origin)&&(active===opened||active===this.app.getParentTab(tab)))this.app.selectTab(origin)
                        return tab.sshSession
                    }
                    await new Promise(resolve=>setTimeout(resolve,300))
                }
                throw new Error(t('请先连接远程主机'))
            }})
        }
        this.render()
    }
    async selectUploadAccount(account:string):Promise<void> {
        const dialog=this.visibleUploadDialog
        if(!dialog||dialog.connecting)return
        dialog.account=account;dialog.error=''
        const entry=dialog.accounts.get(account)
        if(!entry)return
        if(!entry.session?.open&&entry.connect){
            dialog.connecting=true;this.render()
            try {entry.session=await entry.connect()}
            catch(error){dialog.error=String(error);dialog.account=''}
            finally {dialog.connecting=false;this.render()}
        }
        if(this.uploadDialog===dialog&&dialog.account)this.suggestUploadDirectory('/')
    }
    suggestUploadDirectory(value:string):void {
        clearTimeout(this.completionTimer)
        const dialog=this.uploadDialog
        if(!dialog)return
        dialog.directory=value;dialog.candidates=[];dialog.error=''
        dialog.pendingTabs=0;dialog.pendingInput=undefined;dialog.loading=false;dialog.loaded=false
        dialog.revision++
        if(!value.startsWith('/'))return
        this.completionTimer=setTimeout(()=>this.loadUploadCandidates(dialog),160)
    }
    completeUploadDirectory(event:KeyboardEvent,input:HTMLInputElement):void {
        const dialog=this.visibleUploadDialog
        if(!dialog||event.shiftKey||event.isComposing||!input.value.startsWith('/'))return
        if(input.value!==dialog.directory)this.suggestUploadDirectory(input.value)
        if(dialog.loaded&&!dialog.candidates.length)return
        event.preventDefault()
        if(event.repeat)return
        clearTimeout(this.completionTimer)
        dialog.pendingTabs=(dialog.pendingTabs??0)+1
        dialog.pendingInput=input
        if(!dialog.loading)void this.loadUploadCandidates(dialog)
    }
    private async loadUploadCandidates(dialog:NonNullable<typeof this.uploadDialog>):Promise<void>{
        if(dialog!==this.visibleUploadDialog)return
        const session=dialog.accounts.get(dialog.account)?.session
        if(!session?.open)return
        const revision=dialog.revision
        dialog.loading=true
        try {
            const sftp=await session.openSFTP()
            while(dialog===this.visibleUploadDialog&&dialog.revision===revision){
                const value=dialog.directory
                if(!dialog.loaded){
                    const slash=value.lastIndexOf('/'),parent=value.slice(0,slash+1),prefix=value.slice(slash+1)
                    const entries=await sftp.readdir(parent)
                    if(dialog!==this.visibleUploadDialog||dialog.revision!==revision)return
                    dialog.candidates=entries.filter(e=>e.isDirectory&&!e.isSymlink&&e.name!=='.'&&e.name!=='..'&&e.name.startsWith(prefix))
                        .map(e=>parent+e.name+'/').sort().slice(0,30)
                    dialog.loaded=true
                }
                if(!dialog.pendingTabs||!dialog.candidates.length)break
                const input=dialog.pendingInput
                if(!input||input.ownerDocument.activeElement!==input||input.value!==value)break
                dialog.pendingTabs--
                dialog.directory=dialog.candidates[0]
                dialog.candidates=[];dialog.loaded=false
                input.value=dialog.directory
                input.setSelectionRange(input.value.length,input.value.length)
                input.scrollLeft=input.scrollWidth
                this.render()
            }
        } catch { /* A partial path may not exist yet. Validate it on submit. */ }
        finally {
            if(dialog.revision===revision){
                dialog.loading=false;dialog.pendingTabs=0;dialog.pendingInput=undefined
                this.render()
            }
        }
    }
    async submitUpload():Promise<void> {
        const dialog=this.visibleUploadDialog,remote=dialog?.accounts.get(dialog.account)?.session
        if(!dialog||!remote||dialog.pendingTabs||this.uploadBusy)return
        const root=posix.resolve('/',dialog.directory)
        if(!remote.open||!dialog.directory.startsWith('/')){dialog.error=t('请选择远程目录');this.render();return}
        const controller=new AbortController()
        this.uploadController=controller;this.uploadBusy=true;this.uploadPath=root;this.render()
        try {
            if(!(await (await remote.openSFTP()).stat(root)).isDirectory)throw new Error(t('请选择远程目录'))
            const target=remoteWorkspace(remote,root)
            for(const path of dialog.paths){
                controller.signal.throwIfAborted()
                this.uploadPath=path;this.render()
                await pasteWorkspaceItem({path,workspace:dialog.workspace,hostKey:'local'},target,'.',dialog.account,remote,controller.signal)
            }
            this.uploadDialog=undefined
            this.notifications.info(t('上传完成'),dialog.account+' '+root)
        } catch(error) {
            if(!controller.signal.aborted)dialog.error=String(error)
        } finally {
            this.uploadController=undefined;this.uploadBusy=false;this.uploadPath='';this.render()
        }
    }
    private draggedItems?:{workspace:Workspace;paths:string[];hostKey:string;remote?:SSHSession}
    private fileScrollPositions=new WeakMap<object,Map<string,number>>()
    private fileScrollRestoring=false
    private fileScrollKey():string|undefined {
        const workspace=this.browserWorkspace??this.selection?.workspace
        return workspace?JSON.stringify([this.workspaceTreeKey(workspace),this.relativePath||'.']):undefined
    }
    rememberFileScroll(event:Event):void {
        if(this.fileScrollRestoring||this.loading)return
        const key=this.fileScrollKey()
        if(!this.activeTab||!key)return
        let positions=this.fileScrollPositions.get(this.activeTab)
        if(!positions){positions=new Map();this.fileScrollPositions.set(this.activeTab,positions)}
        positions.set(key,(event.target as HTMLElement).scrollTop)
    }
    private restoreFileScroll():void {
        if(!this.viewReady||typeof document==='undefined')return
        const key=this.fileScrollKey(),tab=this.activeTab,version=this.version
        const top=tab&&key?this.fileScrollPositions.get(tab)?.get(key)??0:0
        setTimeout(()=>{
            if(tab!==this.activeTab||version!==this.version||key!==this.fileScrollKey()||this.mode!=='files')return
            const tree=document.querySelector<HTMLElement>('.arw-tree-host .file-tree')
            if(tree)tree.scrollTop=top
            this.fileScrollRestoring=false
        },0)
    }
    private selectedItems(node?:TreeNode):TreeNode[] {
        if(node&&!this.fileSelection.paths.has(node.path))this.fileSelection.select(node.path,this.visibleNodes.map(item=>item.path))
        return this.visibleNodes.filter(item=>this.fileSelection.paths.has(item.path))
    }
    private copySelected(node?:TreeNode,cut=false):void {
        const workspace=this.browserWorkspace??this.selection?.workspace,items=this.selectedItems(node)
        if(!workspace||!items.length||this.fileActionBusy||items.some(item=>item.symlink||item.loading))return
        const paths=topLevelItems(workspace,items.map(item=>item.path))
        copyWorkspaceItem({workspace,cut,path:paths[0],paths,hostKey:this.copyHostKey(workspace),remote:this.selection?.remote??undefined})
        this.notifications.info((cut?t('已剪切'):t('已复制'))+' '+paths.join('、'))
        this.render()
    }
    async deleteSelected(node?:TreeNode):Promise<void> {
        const workspace=this.browserWorkspace??this.selection?.workspace,items=this.selectedItems(node)
        if(!workspace||!items.length||this.fileActionBusy)return
        const paths=topLevelItems(workspace,items.map(item=>item.path)),version=this.version
        await this.runFileAction(workspace,'delete',paths,undefined,path=>deleteWorkspaceItem(workspace,path),version)
    }
    beginRename(node:TreeNode):void {
        if(this.fileActionBusy)return
        this.cancelCreate()
        this.fileSelection.select(node.path,this.visibleNodes.map(item=>item.path))
        this.renamingPath=node.path;this.renameValue=node.name;this.render()
        setTimeout(()=>{const input=document.querySelector<HTMLInputElement>('.arw-tree-host .file-rename-input');input?.focus();input?.select()},0)
    }
    cancelRename():void {this.renamingPath=null;this.render()}
    async finishRename(node:TreeNode):Promise<void> {
        const workspace=this.browserWorkspace??this.selection?.workspace
        if(!workspace||this.fileActionBusy||this.renamingPath!==node.path)return
        if(this.renameValue===node.name){this.cancelRename();return}
        try{
            const target=renamedPath(workspace,node.path,this.renameValue)
            await this.runFileAction(workspace,'rename',[node.path],target,()=>moveWorkspaceItem(workspace,node.path,target),this.version,false)
            this.cancelRename()
        }catch(error){this.error=String(error);this.render()}
    }
    private async runFileAction(workspace:Workspace,action:'copy'|'paste'|'move'|'delete'|'rename',inputs:string[],destination:string|undefined,operation:(path:string)=>Promise<void>,version=this.version,confirm=true,cut=false):Promise<void> {
        if(this.fileActionBusy)return
        const paths=[...inputs],label=action==='copy'?t('复制'):action==='paste'?t('粘贴'):action==='move'?t('移动'):action==='rename'?t('重命名'):t('删除')
        this.fileActionBusy=true;this.render()
        let completed=0,started=false
        try{
            if(confirm){
                const confirmation=await this.platform.showMessageBox({type:'warning',message:t`${label} ${paths.length} 项？`,
                    detail:(cut?t('粘贴成功后将删除源文件或文件夹。')+'\n':'')+paths.join('\n')+(destination?`\n${t('目标：')}${workspacePath(workspace.kind).resolve(workspace.root,destination)}`:'')+(action==='delete'?`\n${t('永久删除，不会移入回收站。')}`:''),buttons:[t('取消'),label],defaultId:0,cancelId:0})
                if(confirmation.response!==1)return
            }
            if(version!==this.version||this.browserWorkspace!==workspace&&this.selection?.workspace!==workspace)return
            started=true;this.error=''
            for(const path of paths){
                this.fileProgress=label+' '+(completed+1)+'/'+paths.length+' · '+path
                this.render()
                await operation(path)
                completed++
            }
            this.notifications.info(t`${label}完成：${completed} 项`)
        }catch(error){this.notifications.error(t`${label}失败`,t`已完成 ${completed}/${paths.length} 项：${String(error)}`)}
        finally{
            this.fileActionBusy=false;this.fileProgress=''
            if(started&&version===this.version){this.fileSelection.clear();await this.refreshFiles({preserveError:true})}
            this.render()
        }
    }
    startFileDrag(node:TreeNode,event:DragEvent):void {
        const workspace=this.browserWorkspace??this.selection?.workspace
        if(!workspace||!event.dataTransfer||this.fileActionBusy||this.renamingPath){event.preventDefault();return}
        const items=this.selectedItems(node)
        this.draggedItems={workspace,hostKey:this.copyHostKey(workspace),remote:this.selection?.remote,paths:topLevelItems(workspace,items.map(item=>item.path))}
        event.dataTransfer.setData('application/x-arw-tree-items','move')
        event.dataTransfer.effectAllowed='move';this.render()
    }
    endFileDrag():void {this.draggedItems=undefined;this.dropTarget=null;this.render()}
    private targetDirectory(workspace:Workspace,node?:TreeNode):string {
        if(!node)return this.relativePath||'.'
        return node.directory&&!node.symlink?node.path:workspacePath(workspace.kind).dirname(node.path)
    }
    async fileTreeKey(event:KeyboardEvent):Promise<void> {
        if((event.target as HTMLElement)?.tagName==='INPUT'||this.fileActionBusy)return
        const modifier=event.ctrlKey||event.metaKey
        if(modifier&&event.key.toLowerCase()==='c'){event.preventDefault();this.copySelected()}
        else if(modifier&&event.key.toLowerCase()==='x'){event.preventDefault();this.copySelected(undefined,true)}
        else if(modifier&&event.key.toLowerCase()==='v'){
            event.preventDefault()
            const workspace=this.browserWorkspace??this.selection?.workspace
            const node=this.visibleNodes.find(item=>item.path===this.fileSelection.current)
            if(workspace)await this.pasteIntoWorkspace(workspace,this.targetDirectory(workspace,node))
        }
        else if(event.key==='Delete'){event.preventDefault();await this.deleteSelected()}
        else if(event.key==='F2'){event.preventDefault();const items=this.selectedItems();if(items.length===1)this.beginRename(items[0])}
        else if(event.key==='Escape'){clearWorkspaceClipboard();this.fileSelection.clear();this.cancelRename()}
    }
    uploadBusy = false
    uploadPath = ''
    dropTarget: string|null = null
    private uploadController?: AbortController
    get canUpload (): boolean {
        const workspace=this.browserWorkspace ?? this.selection?.workspace
        return !this.terminalMode && !this.uploadBusy && !this.fileActionBusy &&
            (workspace?.kind==='local'||(workspace?.kind==='remote'&&!!this.selection?.remote?.open))
    }
    dragLocalFiles (event: DragEvent, node?: TreeNode): void {
        if(event.dataTransfer?.types.includes('application/x-arw-tree-items')){
            event.preventDefault();event.stopPropagation()
            const allowed=!!this.draggedItems&&!this.fileActionBusy&&!node?.loading
            event.dataTransfer.dropEffect=allowed?'move':'none'
            this.dropTarget=allowed?(node?.path??'.'):null
            return
        }
        if (!event.dataTransfer?.types.includes('Files')) return
        event.preventDefault(); event.stopPropagation()
        event.dataTransfer.dropEffect = this.canUpload ? 'copy' : 'none'
        this.dropTarget = this.canUpload ? (node?.path??'.') : null
    }
    leaveLocalFiles (event: DragEvent): void {
        if (event.currentTarget instanceof HTMLElement && event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
        this.dropTarget = null
    }
    cancelUpload (): void { this.uploadController?.abort() }
    async dropLocalFiles (event: DragEvent, node?: TreeNode): Promise<void> {
        event.preventDefault(); event.stopPropagation(); this.dropTarget = null
        if(event.dataTransfer?.types.includes('application/x-arw-tree-items')){
            const drag=this.draggedItems,workspace=this.browserWorkspace??this.selection?.workspace
            this.draggedItems=undefined
            if(!drag||!workspace||node?.loading)return
            const paths=workspacePath(workspace.kind),directory=this.targetDirectory(workspace,node)
            const remote=this.selection?.remote,hostKey=this.copyHostKey(workspace)
            await this.runFileAction(workspace,'move',drag.paths,directory,path=>drag.workspace===workspace
                ?moveWorkspaceItem(workspace,path,paths.resolve(workspace.root,directory,paths.basename(path)))
                :pasteWorkspaceItem({...drag,path,cut:true},workspace,directory,hostKey,remote,undefined,this.transferProgress))
            return
        }
        if (!this.canUpload || !event.dataTransfer) return
        const workspace = this.browserWorkspace ?? this.selection?.workspace
        if (!workspace) return
        const target=this.targetDirectory(workspace,node)
        await this.uploadItems(workspace,target,event)
    }
    private async uploadItems(workspace:Workspace,target:string,input:DragEvent):Promise<void>{
        if(!this.canUpload || workspace!==(this.browserWorkspace??this.selection?.workspace))return
        const remote=this.selection?.remote
        const tab = this.activeTab, version = this.version
        // Chromium only exposes the drag data during the drop event.
        const sources=localFilePaths(input.dataTransfer!.files)
        if(!sources.length)return
        const destination=workspacePath(workspace.kind).resolve(workspace.root,target)
        const confirmation=await this.platform.showMessageBox({type:'warning',message:t('上传'),
            detail:sources.join('\n')+'\n'+t('目标：')+destination,buttons:[t('取消'),t('上传')],defaultId:0,cancelId:0})
        if(confirmation.response!==1||!this.canUpload||tab!==this.activeTab||version!==this.version)return
        const controller = new AbortController()
        this.uploadController = controller; this.uploadBusy = true; this.error = ''; this.render()
        try {
            const progress=(name:string)=>{this.uploadPath=name;this.render()}
            if(workspace.kind==='local'){
                await uploadLocalItems(workspace.root,target,sources,controller.signal,progress)
            }else if(remote){
                for(const path of sources){
                    await pasteWorkspaceItem({workspace:localWorkspace(workspacePath('local').dirname(path)),path,hostKey:'local'},
                        workspace,target,this.copyHostKey(workspace),remote,controller.signal,this.transferProgress)
                }
            }
        } catch (error) {
            if (!controller.signal.aborted) this.notifications.error(t('上传失败'), String(error))
        } finally {
            this.uploadBusy = false; this.uploadPath = ''; this.fileProgress=''; this.uploadController = undefined
            if (tab === this.activeTab && version === this.version) await this.refreshFiles({preserveError: true})
            this.render()
        }
    }
    selection: WorkspaceSelection|null = null
    directoryDraft: string|null = null
    get directoryInput (): string { return this.directoryDraft ?? this.displayDirectory }
    private directoryDisplayRoots=new WeakMap<Workspace,{terminal:object;root:string}>()
    get displayDirectory():string{
        const workspace=this.browserWorkspace??this.selection?.workspace
        const display=workspace&&this.directoryDisplayRoots.get(workspace)
        return display&&display.terminal===this.source
            ?posix.resolve(display.root,this.relativePath.replace(/\\/g,'/')||'.'):this.breadcrumb
    }
    private async updateDirectoryDisplay(workspace:Workspace):Promise<void>{
        const terminal=this.source
        if(!terminal||workspace.kind!=='local'||!isWslTerminal(terminal))return
        try{
            const root=await terminalWorkspaceDisplayPath(terminal,workspace.root)
            this.directoryDisplayRoots.set(workspace,{terminal,root})
            if(terminal===this.source&&workspace===(this.browserWorkspace??this.selection?.workspace))this.render()
        }catch(error){logOperation('转换 WSL 目录显示',{root:workspace.root,error:String(error)})}
    }
    copyDirectory (): void {
        this.platform.setClipboard({text:this.directoryInput})
    }
    directoryCandidates: string[] = []
    directoryCandidateIndex = 0
    directoryInputScroll = 0
    directoryCaretAtEnd = true
    get directoryGhost (): string {
        const candidate=this.directoryCandidates[this.directoryCandidateIndex]
        return this.directoryCaretAtEnd&&candidate?.toLocaleLowerCase().startsWith(this.directoryInput.toLocaleLowerCase())
            ? candidate.slice(this.directoryInput.length) : ''
    }
    focusDirectoryInput (input: HTMLInputElement): void {
        input.setSelectionRange(input.value.length,input.value.length)
        input.scrollLeft=input.scrollWidth
        this.syncDirectoryCaret(input)
    }
    syncDirectoryCaret (input: HTMLInputElement): void {
        this.directoryInputScroll=input.scrollLeft
        this.directoryCaretAtEnd=input.selectionStart===input.value.length&&input.selectionEnd===input.value.length
        this.rememberIfTabbed()
    }
    private directoryCompletionVersion = 0
    private directoryListings = new Map<string,{expires:number; files:Promise<WorkspaceFile[]>}>()
    closeDirectoryCandidates (): void {
        this.directoryCompletionVersion++
        this.directoryCandidates=[]
        this.render()
    }
    private async directoryTargetPath(input:string,workspace:Workspace):Promise<string>{
        if(workspace.kind==='remote')return posix.resolve(this.breadcrumb,input)
        const terminal=this.source
        if(terminal&&isWslTerminal(terminal)&&!/^(?:[a-z]:[\\/]|\\\\)/i.test(input)){
            const native=input.startsWith('/')?input:posix.resolve(await terminalWorkspaceDisplayPath(terminal,this.breadcrumb),input)
            return resolveTerminalWorkspacePath(terminal,native)
        }
        if(terminal&&input.startsWith('/')&&isMsysTerminal(terminal))return resolveTerminalWorkspacePath(terminal,input)
        return resolve(this.breadcrumb,input)
    }
    async updateDirectoryCandidates (value: string): Promise<void> {
        this.directoryDraft=value
        this.rememberBrowsing()
        const version=++this.directoryCompletionVersion,tab=this.activeTab
        this.directoryCandidates=[]
        this.directoryCandidateIndex=0
        const workspace=this.browserWorkspace ?? this.selection?.workspace
        if(!workspace)return
        const separator=workspace.kind==='remote'||!/^[A-Za-z]:[\\/]/.test(value)?'/':'\\'
        const slash=Math.max(value.lastIndexOf('/'),value.lastIndexOf('\\'))
        const prefix=value.slice(slash+1)
        if(prefix==='.'||prefix==='..')return
        const base=slash>=0?value.slice(0,slash+1):''
        const parent=await this.directoryTargetPath(base||'.',workspace).catch(()=>undefined)
        if(!parent)return
        const target=workspace.kind==='local'?terminalLocalWorkspace(parent,this.source??undefined)
            :this.selection?.remote?remoteWorkspace(this.selection.remote,parent):undefined
        if(!target)return
        try {
            let listing=this.directoryListings.get(parent)
            if(!listing||listing.expires<Date.now()){
                if(this.directoryListings.size>=32)this.directoryListings.delete(this.directoryListings.keys().next().value!)
                const files=target.list('.')
                listing={expires:Infinity,files}
                this.directoryListings.set(parent,listing)
                const current=listing
                void files.then(()=>{current.expires=Date.now()+5000},()=>{
                    if(this.directoryListings.get(parent)===current)this.directoryListings.delete(parent)
                })
            }
            const entries=await listing.files
            if(tab!==this.activeTab||version!==this.directoryCompletionVersion||workspace!==(this.browserWorkspace??this.selection?.workspace))return
            this.directoryCandidates=entries.filter(entry=>entry.directory&&entry.name.toLocaleLowerCase().startsWith(prefix.toLocaleLowerCase()))
                .sort((left,right)=>left.name.localeCompare(right.name)).map(entry=>base+entry.name+separator)
            this.rememberBrowsing()
            this.render()
        } catch { if(tab===this.activeTab&&version===this.directoryCompletionVersion)this.closeDirectoryCandidates() }
    }
    moveDirectoryCandidate (offset: number): void {
        const count=this.directoryCandidates.length
        if(count)this.directoryCandidateIndex=(this.directoryCandidateIndex+offset+count)%count
        this.rememberBrowsing()
        this.render()
    }
    acceptDirectoryCandidate (index=this.directoryCandidateIndex): void {
        const candidate=this.directoryCandidates[index]
        if(candidate===undefined)return
        this.directoryDraft=candidate
        this.closeDirectoryCandidates()
        this.rememberBrowsing()
    }
    async completeDirectory (input?: HTMLInputElement): Promise<void> {
        if(!this.directoryCandidates.length)await this.updateDirectoryCandidates(input?.value??this.directoryInput)
        this.acceptDirectoryCandidate()
        if(input){input.value=this.directoryInput;input.setSelectionRange(input.value.length,input.value.length);this.syncDirectoryCaret(input)}
    }
    completeDirectoryRight (event: KeyboardEvent, input: HTMLInputElement): void {
        if(event.ctrlKey||event.altKey||event.metaKey||event.shiftKey||event.isComposing)return
        this.syncDirectoryCaret(input)
        if(!this.directoryGhost)return
        event.preventDefault()
        void this.completeDirectory(input)
    }
    async navigateDirectory (): Promise<void> {
        this.closeDirectoryCandidates()
        const workspace=this.browserWorkspace ?? this.selection?.workspace
        if(!workspace)return
        const input=this.directoryInput.trim()
        if(!input)return
        const terminal=this.selection?.terminal
        const version=this.version
        try {
            const root=await this.directoryTargetPath(input,workspace)
            const target=workspace.kind==='remote' && this.selection?.remote?remoteWorkspace(this.selection.remote,root):workspace.kind==='local'?terminalLocalWorkspace(root,this.source??undefined):undefined
            if(!target)return
            await target.list('.')
            if(version!==this.version || terminal!==this.selection?.terminal)return
            this.directoryDraft=null
            await this.showWorkspace(target)
        } catch(error) { if(version===this.version){this.error=String(error);this.render()} }
    }
    hint = t('选择一个本地或 SSH 终端')
    terminalShell:RemoteShell='bash'
    terminalModeSwitching=false
    mode: 'files'|'git'|'activity' = 'files'
    private viewScroll={savedWorkspaces:0,browser:0,footer:0}
    private get currentActivityScopes (): Set<string> {
        if (!this.isRemote || !this.source) return new Set()
        const tab=this.browsingKey(this.selection) as {getAllTabs?:()=>object[]}|undefined
        return new Set([this.source, ...(tab?.getAllTabs?.() ?? [])].map(terminal=>activityScope(terminal)))
    }
    private activityCache?:{scopes:Set<string>;events:AgentActivity[]}
    get activities (): AgentActivity[] {
        const scopes=this.currentActivityScopes,cached=this.activityCache
        if(cached&&scopes.size===cached.scopes.size&&[...scopes].every(key=>cached.scopes.has(key)))return cached.events
        const events=agentActivity.forScopes(scopes)
        this.activityCache={scopes,events}
        return events
    }
    activityCategory = 'all'
    activityStatus = 'all'
    private activityRender?:ReturnType<typeof setTimeout>
    private unsubscribeActivity = agentActivity.subscribe(() => {
        this.activityCache=undefined
        if(!this.isRemote||this.activityRender)return
        this.activityRender=setTimeout(()=>{this.activityRender=undefined;this.render()},50)
    })
    readonly loadingActivityDiffs = new Set<number>()
    restoringActivity?: number
    lastActivityRestore?: {id: number; error?: string}

    async restoreActivity(activity: AgentActivity): Promise<void> {
        if (!activity.restore || this.restoringActivity !== undefined) return
        this.restoringActivity = activity.id
        this.render()
        try {
            const confirmation = await this.platform.showMessageBox({
                type: 'warning',
                message: t('还原本次 AI 操作涉及的文件？'),
                detail: `${activity.path ?? activity.root}\n${t('还原会覆盖这些路径上的当前更改。')}`,
                buttons: [t('取消'), t('还原更改')],
                defaultId: 0, cancelId: 0,
            })
            if (confirmation.response !== 1) return
            if(!activity.restore||activity.snapshotExpired)return
            await activity.restore()
            if(activity.snapshotId)agentActivity.markRestored(activity.snapshotId)
            this.lastActivityRestore = {id: activity.id}
        } catch (error) {
            this.lastActivityRestore = {id: activity.id, error: error instanceof Error ? error.message : String(error)}
        } finally {
            this.restoringActivity = undefined
            this.render()
        }
    }

    async showActivityDiff(activity: AgentActivity): Promise<void> {
        const workspace = this.selection?.workspace
        if (!workspace || !activity.loadDiff || this.loadingActivityDiffs.has(activity.id)) return
        const source = this.source
        const tab = this.activeTab
        this.loadingActivityDiffs.add(activity.id)
        this.render()
        try {
            const patch = await activity.loadDiff()
            if (tab !== this.activeTab || source !== this.source) return
            await openFilePane(this.app, {
                type: ArwEditorComponent,
                inputs: {
                    workspace, filePath: activity.path || activity.root, readonly: true, diffPatch: patch,
                    diffLabel: t('操作前快照与当前文件的差异'),
                    diffDescription: activity.root, diffActivityId:activity.id,
                    diffSnapshot: true,
                },
            }, source, this.config?.store.omw?.fileLayout, this.tabs)
        } catch (error) {
            this.notifications.error(t('无法读取快照差异'), String(error))
        } finally {
            this.loadingActivityDiffs.delete(activity.id)
            this.render()
        }
    }
    get visibleActivities (): AgentActivity[] {
        return this.activities.filter(event => (this.activityCategory === 'all' || event.category === this.activityCategory || (this.activityCategory==='diff'&&event.loadDiff))
            && (this.activityStatus === 'all' || event.status === this.activityStatus || (this.activityStatus === 'error' && event.status === 'denied')))
    }
    get runningActivities (): number {
        let count=0
        for(const event of this.activities)if(event.status==='running')count++
        return count
    }
    trackActivity (_index: number, event: AgentActivity): number { return event.id }
    activityLabel (event: AgentActivity): string {
        if(event.operation==='invalid')return t('无效请求')
        const labels:Record<string,string>={
            remote_upload:t('上传文件'), remote_download:t('下载文件'),
            remote_git_pull:t('通过本地 Git 拉取'), remote_git_push:t('通过本地 Git 推送'),
            current_remote_file:t('获取当前远程文件'), remote_list:t('列出目录'), remote_list_many:t('批量列出目录'),
            remote_read:t('读取文件'), remote_read_many:t('批量读取文件'),
            remote_search:t('搜索文件内容或名称'), remote_output:t('读取命令输出'),
            remote_write:t('写入文件'), remote_edit:t('编辑文件'), remote_create:t('创建文件或目录'),
            remote_create_file:t('创建文件'), remote_create_dir:t('创建文件夹'),
            remote_delete:t('删除文件或目录'), remote_chmod:t('修改文件权限'), remote_move:t('移动文件或目录'),
            run_remote_command:t('执行命令'), arw_cli_batch:t('批量操作'), list_remote_workspaces:t('查询工作区'),
        }
        return Object.hasOwn(labels,event.operation)?labels[event.operation]:event.operation
    }
    activityState (event: AgentActivity): string {
        if (event.aborting) return t('正在中止')
        return {aborted:t('已中止'), running:t('执行中'), success:t('成功'), error:t('失败'), denied:t('已拦截')}[event.status]
    }
    async clearActivities (): Promise<void> {
        const scopes=this.currentActivityScopes
        if (!scopes.size) return
        const confirmation = await this.platform.showMessageBox({type:'warning', message:t('清空当前标签页已完成的远程操作？执行中的操作和安全审计日志会保留。'), buttons:[t('取消'),t('清空')], defaultId:0, cancelId:0})
        if (confirmation.response === 1) { for(const scope of scopes)agentActivity.clear(scope); this.rememberIfTabbed() }
    }
    nodes: TreeNode[] = []
    relativePath = ''
    loading = false
    manualRefreshing = false
    private manualRefreshRequest = 0
    gitLoading = false
    private gitWorkspace?:Workspace
    repositories:GitRepositoryView[]=[]
    gitNoticeByRoot=new Map<string,{error:string;message?:string}>()
    gitNotice=''
    private collapsed=new Map<string,boolean>()
    private gitScanCompleted=false
    private gitScope?:string
    private treeRequest=0
    private gitVersion=0
    private gitAbort?:AbortController
    private gitScan?:Promise<void>
    private backgroundScan=false
    private gitScanCache=new Map<string,GitScanCache>()
    private readonly automaticGitScans=new Set<string>()
    private gitNeedsScan=false
    error = ''
    dismissError(field:'error'|'gitSetupError'='error'):void{
        this[field]='';this.rememberIfTabbed();this.render()
    }
    dismissRepositoryError(repository:GitRepositoryView,field:'error'|'inspectorError'='error'):void{
        repository[field]=''
        if(field==='error'){
            const notice=this.gitNoticeByRoot.get(repository.root)
            if(notice)this.gitNoticeByRoot.set(repository.root,{...notice,error:''})
        }
        this.rememberIfTabbed();this.render()
    }
    gitGroups: Array<{title:string; staged:boolean; changes:GitChange[]}> = []
    private version = 0
    private treeAbort?:AbortController
    private subscription: Subscription
    projects: ArwProject[] = []
    activeProject = ''
    projectsExpanded = true
    get terminalMode():boolean {return Boolean(this.source&&isTerminalCommandMode(this.source))}
    commitMessages = new Map<string,string>()
    private browserWorkspace?: Workspace
    private tabStates=new WeakMap<object,Map<string,TabState>>()
    private workspaceTrees=new WeakMap<object,Map<string,{nodes:TreeNode[];relativePath:string}>>()
    private workspaceFilters=new WeakMap<object,Map<string,string>>()
    private rememberWorkspaceFilter():void {
        if(!this.activeTab||!this.browserWorkspace)return
        let filters=this.workspaceFilters.get(this.activeTab)
        if(!filters){filters=new Map();this.workspaceFilters.set(this.activeTab,filters)}
        filters.set(this.workspaceTreeKey(this.browserWorkspace),this.filterText)
    }
    private workspaceTreeKey(workspace:Workspace):string {
        const context=this.projectContext(workspace)
        return JSON.stringify([context.kind,context.host,context.root])
    }
    private workspaceStateKey(selection:WorkspaceSelection|null|undefined):string {
        const workspace=selection?.workspace
        if(!workspace)return ''
        if(workspace.kind==='local')return 'local'
        return `remote:${this.projectContext(workspace).host}`
    }
    private rememberWorkspaceTree():void {
        if(!this.activeTab||!this.browserWorkspace||this.loading||this.relativePath)return
        let trees=this.workspaceTrees.get(this.activeTab)
        if(!trees){trees=new Map();this.workspaceTrees.set(this.activeTab,trees)}
        trees.set(this.workspaceTreeKey(this.browserWorkspace),{nodes:this.nodes.map(node=>({...node,loading:false})),relativePath:this.relativePath})
    }
    private activeTab?:object
    private syncWorkspaceAiVisibility(hasWorkspace:boolean):void {
        const active=this.app.activeTab
        const split=active&&'getAllTabs' in active?active as SplitTabComponent:this.app.getParentTab?.(active as any)
        if(!split||typeof split.getAllTabs!=='function')return
        if(setWorkspaceAiPanesSuppressed(split,!hasWorkspace))tileWorkspacePanes(this.app,split,true)
    }
    private browsingKey(selection:WorkspaceSelection|null):object|undefined{
        let tab:object|undefined=selection?.terminal
        const visited=new Set<object>()
        while(tab&&!visited.has(tab)){
            visited.add(tab)
            const parent=this.app.getParentTab?.(tab as any)
            if(!parent||visited.has(parent))break
            tab=parent
        }
        return tab
    }
    private stateSnapshot(captureScroll=true):TabState{
        if(captureScroll)this.captureScroll()
        return {
            gitScanCache:new Map(this.gitScanCache),
            catalog:this.selection?.workspace,browserWorkspace:this.browserWorkspace,nodes:this.nodes,
            directoryPending:this.loading&&!this.nodes.length,
            relativePath:this.relativePath,activeProject:this.activeProject,filterText:this.filterText,
            directoryDraft:this.directoryDraft,directoryCandidates:[...this.directoryCandidates],directoryCandidateIndex:this.directoryCandidateIndex,
            directoryInputScroll:this.directoryInputScroll,directoryCaretAtEnd:this.directoryCaretAtEnd,directoryListings:new Map(this.directoryListings),
            mode:this.mode,projectsExpanded:this.projectsExpanded,
            commitMessages:new Map(this.commitMessages),
            gitNoticeByRoot:new Map(this.gitNoticeByRoot),repositories:[...this.repositories],gitGroups:[...this.gitGroups],
            gitWorkspace:this.gitWorkspace,gitNotice:this.gitNotice,gitScanCompleted:this.gitScanCompleted,gitScope:this.gitScope,
            error:this.error,activityCategory:this.activityCategory,activityStatus:this.activityStatus,
            gitSetupMode:this.gitSetupMode,gitSetupName:this.gitSetupName,gitSetupEmail:this.gitSetupEmail,gitSetupUrl:this.gitSetupUrl,
            gitSetupDirectory:this.gitSetupDirectory,gitSetupRoot:this.gitSetupRoot,gitSetupError:this.gitSetupError,gitSetupProgress:this.gitSetupProgress,
            terminalShell:this.terminalShell,
            collapsed:new Map(this.collapsed),viewScroll:{...this.viewScroll},
        }
    }
    private saveActiveState(captureScroll=true):void{
        if(!this.activeTab||!this.selection?.workspace)return
        let states=this.tabStates.get(this.activeTab)
        if(!states){states=new Map();this.tabStates.set(this.activeTab,states)}
        states.set(this.workspaceStateKey(this.selection),this.stateSnapshot(captureScroll))
        const terminal=this.selection?.terminal
        if(terminal&&this.browserWorkspace)rememberWorkspace(terminal,this.breadcrumb,this.mode)
    }
    private captureScroll():void{
        if(!this.viewReady||typeof document==='undefined')return
        const saved=document.querySelector<HTMLElement>('.arw-tree-host .saved-workspaces')
        const browser=document.querySelector<HTMLElement>('.arw-tree-host .browser-area')
        const footer=document.querySelector<HTMLElement>('.arw-tree-host .workspace-footer')
        if(saved)this.viewScroll.savedWorkspaces=saved.scrollTop
        if(browser)this.viewScroll.browser=browser.scrollTop
        if(footer)this.viewScroll.footer=footer.scrollTop
    }
    private restoreScroll(scroll:{savedWorkspaces:number;browser:number;footer:number}):void{
        this.viewScroll={...scroll}
        if(!this.viewReady)return
        const tab=this.activeTab,version=this.version
        setTimeout(()=>{
            if(tab!==this.activeTab||version!==this.version)return
            const set=(selector:string,value:number)=>{const element=document.querySelector<HTMLElement>(`.arw-tree-host ${selector}`);if(element)element.scrollTop=value}
            set('.saved-workspaces',scroll.savedWorkspaces);set('.browser-area',scroll.browser);set('.workspace-footer',scroll.footer)
            this.restoreFileScroll()
        })
    }
    private restoreTabState(key:object,selection:WorkspaceSelection):void{
        this.workspaceSwitchNotice=''
        this.fileSelection.clear();this.renamingPath=null
        this.treeAbort?.abort()
        const state=this.tabStates.get(key)?.get(this.workspaceStateKey(selection))
        if(!state){
            this.resetVisibleState()
            const saved=workspaceRecoveryState(selection.terminal)
            if(saved&&selection.workspace&&(selection.workspace.kind==='local'||selection.remote)){
                this.loadProjects(selection.workspace)
                this.mode=saved.mode==='activity'&&!selection.remote?'files':saved.mode
                const workspace=selection.remote?remoteWorkspace(selection.remote,saved.root):terminalLocalWorkspace(saved.root,this.source??undefined)
                void this.showWorkspace(workspace,true)
            }else void this.refresh(true)
            return
        }
        this.gitAbort?.abort();this.gitAbort=undefined;this.version++;this.treeRequest++;this.gitVersion++
        this.restoreLoadedState(state,selection)
    }
    private resetVisibleState():void{
        this.treeAbort?.abort()
        this.manualRefreshRequest++;this.manualRefreshing=false
        this.version++;this.treeRequest++;this.gitVersion++
        this.gitAbort?.abort();this.gitAbort=undefined
        this.gitScanCache=new Map();this.gitNeedsScan=false
        this.loading=false;this.gitLoading=false;this.browserWorkspace=undefined
        this.nodes=[];this.relativePath='';this.filterText='';this.directoryDraft=null;this.directoryCandidates=[]
        this.directoryCandidateIndex=0;this.directoryInputScroll=0;this.directoryCaretAtEnd=true;this.directoryListings.clear()
        this.mode='files';this.projectsExpanded=true
        this.commitMessages=new Map();this.gitNoticeByRoot=new Map();this.repositories=[];this.gitGroups=[];this.gitWorkspace=undefined
        this.gitNotice='';this.gitScanCompleted=false;this.gitScope=undefined;this.error='';this.collapsed=new Map()
        this.activityCategory='all';this.activityStatus='all'
        this.gitSetupMode=null;this.gitSetupName='';this.gitSetupEmail='';this.gitSetupUrl='';this.gitSetupDirectory='';this.gitSetupRoot=''
        this.gitSetupError='';this.gitSetupBusy=false;this.gitSetupProgress=''
        this.terminalShell='bash'
        this.viewScroll={savedWorkspaces:0,browser:0,footer:0};this.projects=[];this.activeProject=''
    }
    private restoreLoadedState(state:TabState,selection:WorkspaceSelection):void{
        this.manualRefreshRequest++;this.manualRefreshing=false
        this.gitScanCache=new Map(state.gitScanCache);this.gitNeedsScan=false
        this.browserWorkspace=state.browserWorkspace?.kind==='remote'&&selection.remote
            ? remoteWorkspace(selection.remote,state.browserWorkspace.root) : state.browserWorkspace
        if(this.browserWorkspace)void this.updateDirectoryDisplay(this.browserWorkspace)
        this.nodes=state.nodes;this.relativePath=state.relativePath;this.filterText=state.filterText
        this.directoryDraft=state.directoryDraft;this.directoryCandidates=state.directoryCandidates
        this.directoryCandidateIndex=state.directoryCandidateIndex;this.directoryInputScroll=state.directoryInputScroll;this.directoryCaretAtEnd=state.directoryCaretAtEnd
        this.directoryListings=new Map(state.directoryListings)
        this.mode=state.mode==='activity'&&!this.isRemote?'files':state.mode;this.projectsExpanded=state.projectsExpanded
        this.commitMessages=new Map(state.commitMessages)
        this.gitNoticeByRoot=new Map(state.gitNoticeByRoot);this.repositories=state.repositories;this.gitGroups=state.gitGroups
        this.gitWorkspace=state.gitWorkspace;this.gitNotice=state.gitNotice;this.gitScanCompleted=state.gitScanCompleted;this.gitScope=state.gitScope
        const reconnected=selection.remote&&state.catalog!==selection.workspace
        this.error=reconnected?'':state.error;this.collapsed=new Map(state.collapsed)
        this.activityCategory=state.activityCategory;this.activityStatus=state.activityStatus
        this.gitSetupMode=state.gitSetupMode;this.gitSetupName=state.gitSetupName;this.gitSetupEmail=state.gitSetupEmail
        this.gitSetupUrl=state.gitSetupUrl;this.gitSetupDirectory=state.gitSetupDirectory;this.gitSetupRoot=state.gitSetupRoot
        this.gitSetupError=state.gitSetupError;this.gitSetupProgress=state.gitSetupProgress
        this.terminalShell=state.terminalShell
        this.loading=false;this.gitLoading=false
        this.loadProjects(selection.workspace);this.activeProject=state.activeProject
        this.restoreScroll(state.viewScroll);this.render()
        if(!this.browserWorkspace){void this.refresh(true);return}
        this.watchWorkspace()
        // Restoring the tab invalidated the first read while SSH was authenticating.
        if(state.directoryPending||reconnected)void this.refreshFiles()
        if(reconnected){
            this.gitScanCache.clear()
            this.gitNeedsScan=true
            this.automaticGitScans.delete(this.currentGitScope())
        }
    }
    private projectContext (workspace: Workspace): Workspace {
        const remote = this.selection?.remote
        // A dedicated SSH pane can be selected before its own session authenticates.
        if(workspace.kind==='remote'&&workspace.identityKey&&!remote?.open){
            try{
                const identity=JSON.parse(workspace.identityKey)
                if(Array.isArray(identity)&&identity.length===4&&identity[1]===workspace.host){
                    return {...workspace,host:JSON.stringify(identity.slice(1))}
                }
            }catch{ /* Fall back to the session for legacy identities. */ }
        }
        return remote ? { ...workspace, host: JSON.stringify([workspace.host, remote.profile.options.port ?? 22, remote.authUsername ?? remote.profile.options.user ?? '']) } : workspace
    }
    private savedWorkspace (project: ArwProject): Workspace|undefined {
        const base = this.selection?.workspace
        if (!base) return undefined
        const workspace = base.kind === 'local' ? terminalLocalWorkspace(project.root,this.source??undefined)
            : this.selection?.remote ? remoteWorkspace(this.selection.remote, project.root) : undefined
        return workspace ? {...workspace,sourceWorkspace:workspace,id:project.id} : undefined
    }
    constructor (private registry: WorkspaceRegistry, private app: AppService,
        private notifications: NotificationsService, private forwarding: ForwardingService,
        private tasks: GitTasksService, private ai: AiLauncherService, private platform: PlatformService,
        private projectStore?: ProjectStore, private changeDetector?: ChangeDetectorRef, private config?:ConfigService, private tabs?:TabsService,
        private profiles?:ProfilesService) {
        this.subscription = registry.current.subscribe(next => {
            const nextTab=this.browsingKey(next),tabChanged=nextTab!==this.activeTab
            // SSH workspace terminals can briefly publish a selection without a
            // remote binding while Tabby finishes authenticating the session.
            // Keep the current tab's UI during that transient state; the next
            // registry emission will provide the actual workspace.
            if(this.selection?.workspace&&!next?.workspace
                &&next?.terminal===this.selection.terminal
                &&(next?.hint===t('正在连接 SSH…')||next?.hint===t('等待来源终端重新连接 SSH…')||next?.hint?.startsWith(t`等待连接远程工作区：`))){return}
            if(!next?.workspace)this.syncWorkspaceAiVisibility(false)
            if(tabChanged||!next?.workspace)this.saveActiveState()
            if((tabChanged||!next?.workspace)&&this.selection?.workspace)this.stopForwarding()
            if (!next?.workspace) {
                this.activeTab=nextTab;this.selection=next;this.resetVisibleState()
                this.hint=next?.hint ?? t('选择一个本地或 SSH 终端');this.render()
                return
            }
            const sameRemote=this.selection?.remote===next.remote
            const changedOwner=this.source!==(next.sourceTerminal??next.terminal)
            if(!tabChanged&&sameRemote&&this.browserWorkspace&&this.selection?.workspace&&changedOwner&&next.workspace.root!==this.selection.workspace.root&&!this.switchingWorkspace){
                this.saveActiveState()
                this.selection=next
                void this.showWorkspace(next.workspace)
                return
            }
            if(!tabChanged&&this.browserWorkspace&&this.selection?.workspace&&sameRemote){
                const workspaceChanged=this.selection.workspace!==next.workspace
                if(this.selection.terminal!==next.terminal||this.selection.pathSource==='restored')this.selection=next
                else if(workspaceChanged)this.selection=next
                if(workspaceChanged&&next.workspace&&next.remote){
                    const previous=this.browserWorkspace
                    this.browserWorkspace={...remoteWorkspace(next.remote,previous.root),id:previous.id}
                    this.error=''
                    this.loadProjects(next.workspace)
                    this.disposeWorkspaceWatch();this.watchWorkspace()
                    if(this.mode==='files')void this.refreshFiles()
                    if(this.mode==='git')void this.gitStatus()
                    void refreshOpenedWorkspaceFiles(this.app,next.workspace)
                }
                this.restoreProjectForwarding();this.rememberBrowsing();return
            }
            if(!tabChanged&&this.browserWorkspace)this.saveActiveState()
            this.activeTab=nextTab;this.selection=next
            if(nextTab){
                this.restoreTabState(nextTab,next)
                if(next.remote?.open&&!sameRemote)this.ensureGitScan()
            }
            else {this.resetVisibleState();void this.refresh(true)}
        })
        this.subscription.add(this.projectStore?.changed?.subscribe(()=>this.render()))
        registry.setAiLauncher?.((selection,agent,leader)=>{
            const id=this.resolveAiAgent(agent)
            return this.ai.launchConfigured(selection,id,leader)
        },()=>this.aiAgents.map(aiDisplayName))
        this.subscription.add(registry.aiSessions?.changed.subscribe(()=>this.render()))
        this.subscription.add(registry.sessionFocused?.subscribe(({workspace})=>{
            if(!workspace||this.terminalMode)return
            const project=this.projects.find(p=>p.root===workspace.root)
            if(project)this.activeProject=project.id
            if(this.browserWorkspace?.root!==workspace.root||this.browserWorkspace?.identityKey!==workspace.identityKey){
                this.mode='files'
                void this.showWorkspace(workspace)
            }
            this.render()
        }))
        this.subscription.add(new Subscription(() => this.disposeWorkspaceWatch()))
    }
    readonly retryingProjects=new Set<string>()
    async retryProjectForwarding(project:ArwProject,event:Event):Promise<void> {
        event.stopPropagation()
        if(this.switchingWorkspace||this.retryingProjects.has(project.id)||!this.projectStore)return
        const workspace=this.savedWorkspace(project),selection=this.selection,tab=this.activeTab
        if(workspace?.kind!=='remote'||!selection?.remote)return
        this.retryingProjects.add(project.id);this.render()
        try {
            await this.projectStore.retry(project,workspace,selection.remote,selection.sourceTerminal??selection.terminal)
        } catch(error) {
            if(tab===this.activeTab)this.error=String(error)
        } finally {this.retryingProjects.delete(project.id);this.render()}
    }
    projectForwarding(project:ArwProject):string {return this.projectStore?.state?.(project.id).phase??'saved'}
    projectForwardingTitle(project:ArwProject):string {
        if (!this.isRemote) return project.root
        const state=this.projectStore?.state?.(project.id),labels={saved:t('未转发'),starting:t('正在建立转发'),forwarding:t('转发中'),error:t('转发失败（最近请求或连接出错）')}
        return [project.root,labels[state?.phase??'saved'],...(state?.logs.length?[t('最近错误日志：'),...state.logs]:[])].join('\n')
    }
    private viewReady = false
    private render (): void {
        if (this.viewReady) this.changeDetector?.detectChanges()
    }
    filterText = ''
    toggleProjects ():void {this.projectsExpanded=!this.projectsExpanded;this.rememberIfTabbed()}
    updateFilter (value:string):void {this.filterText=value;this.rememberWorkspaceFilter();this.rememberIfTabbed()}
    setActivityCategory (value:string):void {this.activityCategory=value;this.rememberIfTabbed()}
    setActivityStatus (value:string):void {this.activityStatus=value;this.rememberIfTabbed()}
    private autoFetchRequest=0
    private autoFetch?:Promise<void>
    setMode (mode:'files'|'git'|'activity'):void{
        if(mode==='activity'&&!this.isRemote)return
        const enteringGit=mode==='git'&&this.mode!=='git'
        const returningToFiles=mode==='files'&&this.mode!=='files'
        if(mode!==this.mode)this.autoFetchRequest++
        this.mode=mode
        if(this.selection?.workspace)this.rememberBrowsing()
        if(enteringGit)this.autoFetch=this.fetchOnGitEntry(this.autoFetchRequest)
        this.render()
        if(mode==='files')this.restoreFileScroll()
        // Git and activity can change files while the directory view is hidden.
        if(returningToFiles)void this.refreshFiles({background:true})
    }
    private async fetchOnGitEntry(request:number):Promise<void>{
        const tab=this.activeTab,workspace=this.selection?.workspace
        const active=()=>request===this.autoFetchRequest&&tab===this.activeTab&&workspace===this.selection?.workspace&&this.mode==='git'
        if(!workspace)return
        try{
            if(!this.browserWorkspace)await this.refresh()
            this.ensureGitScan()
            await this.gitScan
            if(!active())return
            for(const repository of [...this.repositories]){
                if(!active())return
                if(repository.busy||repository.loading)continue
                if(repository.workspace.kind==='remote'&&!['tracked','missing-upstream'].includes(repository.syncState?.kind??''))continue
                await this.syncGit('fetch',repository,true)
            }
        }catch(error){logOperation('自动提取 Git 上游状态',{root:workspace.root,error:String(error)})}
    }
    private loadProjects (workspace?: Workspace): void {
        this.projects = !this.terminalMode&&workspace&&this.projectStore ? this.projectStore.list(this.projectContext(workspace)) : []
        const names=workspaceNames(this.projects.map(project=>({kind:workspace?.kind??'local',root:project.root})),false)
        this.projects=this.projects.map((project,index)=>({...project,name:names[index]}))
        this.activeProject = this.projects.find(project=>project.root===this.breadcrumb)?.id ?? ''
        this.restoreProjectForwarding()
        const split=this.activeTab as SplitTabComponent|undefined
        const selected=this.browserWorkspace??workspace
        const identity=selected&&fileWorkspaceToken(selected)
        if(split?.getAllTabs&&identity&&(this.activeProject||this.terminalMode)){
            if(selectPaneWorkspace(split,identity))tileWorkspacePanes(this.app,split,true)
        }else this.syncWorkspaceAiVisibility(Boolean(this.activeProject||this.terminalMode))
        // Only the workspace root is saved automatically; browsing into a subdirectory must not add it.
        if(!this.relativePath)this.ensureWorkspace(workspace)
    }
    private autoWorkspaceRequests=new WeakMap<Workspace,Promise<void>>()
    /** A terminal that opens in its login directory has no saved workspace yet; save and enter it. */
    private ensureWorkspace (workspace?: Workspace): void {
        if(!workspace||!this.projectStore||this.terminalMode)return
        const context=this.projectContext(workspace)
        if(this.projectStore.list(context).some(project=>project.root===workspace.root))return
        if(this.autoWorkspaceRequests.has(workspace))return
        const tab=this.activeTab
        const request=this.projectStore.ensure(context,workspace.root).then(project=>{
            if(!project||tab!==this.activeTab||this.selection?.workspace!==workspace||this.breadcrumb!==project.root)return
            this.loadProjects(workspace)
            this.activeProject=project.id
            this.render()
        }).catch(error=>logOperation('自动添加登录目录工作区',{root:workspace.root,error:String(error)}))
            .finally(()=>{if(this.autoWorkspaceRequests.get(workspace)===request)this.autoWorkspaceRequests.delete(workspace)})
        this.autoWorkspaceRequests.set(workspace,request)
    }
    private restoreProjectForwarding():void {
        // Remote forwarding is acquired by AI terminals, not by browsing a workspace.
    }
    sessionsExpanded=true
    toggleSessions():void {
        this.sessionsExpanded=!this.sessionsExpanded
        this.render()
    }
    readonly sessionLabels={unknown:'未知',idle:'空闲',working:'工作中',blocked:'待输入',done:'已完成',error:'失败'}
    readonly sessionIcons:Record<AiSession['state'],string>={
        unknown:'fa-question-circle',idle:'',working:'fa-circle-notch',
        blocked:'fa-hand-paper',done:'fa-check-circle',error:'fa-exclamation-triangle',
    }
    get aiSessions():AiSession[]{return this.registry.aiSessions?.list??[]}
    get waitingCount():number{return this.aiSessions.filter(item=>item.state==='blocked').length}
    focusAiSession(item:AiSession):void {
        if(!this.aiSessions.includes(item))return
        this.registry.focusSession(item)
        highlightPane(item.terminal,this)
    }
    private resolveAiAgent (agent?:string):string|undefined {
        const agents=this.aiAgents
        if(!agent)return agents[0]?.id
        const query=agent.toLocaleLowerCase()
        const match=agents.find(item=>item.id===agent)??agents.find(item=>aiDisplayName(item).toLocaleLowerCase()===query)
            ??agents.find(item=>aiName(item.command).toLocaleLowerCase()===query)
        if(!match)throw Error('No such AI configuration')
        return match.id
    }
    get aiAgents (): ReturnType<typeof configuredAiCommands> {
        return configuredAiCommands(this.config?.store.omw)
    }
    private projectAgent(project:ArwProject) {
        const agents=this.aiAgents
        return agents.find(agent=>agent.id===project.agentId)??agents[0]
    }
    projectAgentId (project:ArwProject):string {
        return this.projectAgent(project)?.id??''
    }
    readonly aiAgentName=aiDisplayName
    projectAgentName(project:ArwProject):string {
        const selected=this.projectAgent(project)
        return selected?aiDisplayName(selected):''
    }
    hasProjectAgent (project:ArwProject):boolean {
        return Boolean(this.projectAgentId(project))
    }
    async selectProjectAgent (project:ArwProject,agentId:string):Promise<void> {
        if(this.switchingWorkspace||this.terminalMode||!this.projectStore||!this.selection?.workspace)return
        try{
            await this.projectStore.setAgent(this.projectContext(this.selection.workspace),project.id,agentId)
            project.agentId=agentId
            this.projects=this.projects.map(candidate=>candidate.id===project.id?{...candidate,agentId}:candidate)
            this.error=''
        }catch(error){this.error=String(error)}
        this.render()
    }
    get currentFolder (): string { return this.breadcrumb }
    async addProject (root?: string): Promise<void> {
        const workspace = this.selection?.workspace
        if (!workspace || !this.projectStore || this.terminalMode) return
        const tab=this.activeTab,version=this.version
        if(root===undefined){
            if(this.directoryDraft===null)root=this.currentFolder
            else {
                const input=this.directoryInput.trim(),browser=this.browserWorkspace??workspace
                if(!input)return
                try{
                    root=await this.directoryTargetPath(input,browser)
                    const target=browser.kind==='remote'&&this.selection?.remote
                        ?remoteWorkspace(this.selection.remote,root)
                        :browser.kind==='local'?terminalLocalWorkspace(root,this.source??undefined):undefined
                    if(!target)return
                    await target.list('.')
                }catch(error){if(tab===this.activeTab&&version===this.version){this.error=String(error);this.render()}return}
                if(tab!==this.activeTab||version!==this.version)return
            }
        }
        const project = await this.projectStore.add(this.projectContext(workspace), root)
        if(tab!==this.activeTab)return
        this.loadProjects(workspace)
        if (!project) { this.notifications.info(t('此目录已在工作区列表中')); return }
        this.projectsExpanded=true;this.activeProject=project.id;this.render()
        const backend=this.savedWorkspace(project)
        if (backend?.kind === 'remote') {
            try { await this.projectStore.open(project,backend,this.selection?.remote,this.selection?.sourceTerminal??this.selection?.terminal) }
            catch (error) { if(tab===this.activeTab){this.error=t`工作区已保存，但转发开启失败：${String(error)}`;this.render()} }
        }
    }
    switchingWorkspace=false
    workspaceSwitchNotice=''
    private projectSelectionRequest=0
    async selectProject (project: ArwProject): Promise<void> {
        if(this.switchingWorkspace)return
        let workspace=this.savedWorkspace(project)
        if(!workspace)return
        ++this.projectSelectionRequest
        this.switchingWorkspace=true
        this.workspaceSwitchNotice=''
        const originalTab=this.app.activeTab
        try {
            const terminal=await this.openWorkspaceTerminal(project,workspace)
            const split=terminal&&this.app.getParentTab(terminal)
            if(this.app.activeTab!==originalTab&&this.app.activeTab!==split)return
            this.mode='files'
            if(terminal){
                const remote=isSshTab(terminal)?(terminal.sshSession?.open?terminal.sshSession:undefined):this.selection?.remote
                if(remote&&workspace.kind==='remote'){
                    const backend=remoteWorkspace(remote,project.root)
                    workspace={...backend,sourceWorkspace:backend,id:project.id}
                }
                this.registry.bindWorkspaceTerminal?.(terminal,terminal,workspace,remote)
            }
            if(split&&terminal)this.registry.selectWorkspaceTerminal?.(split,terminal)
            const identity=fileWorkspaceToken(workspace)
            if(identity)activateWorkspacePanes(this.app,identity,split?terminal:undefined)
            else if(split)tileWorkspacePanes(this.app,split,true,terminal)
            // Focusing a pane can synchronously restore the previous tab snapshot.
            this.activeProject=project.id
            if(this.browserWorkspace?.id!==workspace.id||this.relativePath||this.browserWorkspace?.root!==workspace.root)void this.showWorkspace(workspace)
            if(typeof window!=='undefined'&&!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches){
                for(const element of Array.from(document.querySelectorAll('.arw-tree-host .browser-area, .arw-tree-layout .content-tab-active'))){
                    element.animate?.([{opacity:0.55,transform:'translateY(4px)'},{opacity:1,transform:'translateY(0)'}],
                        {duration:180,easing:'ease-out'})
                }
            }
        }catch(error){
            const message=redactSensitiveText(error instanceof Error?error.message:String(error))
            logOperation('打开工作区专属终端',{workspace:project.id,error:message})
            this.workspaceSwitchNotice=message
        }finally{
            this.switchingWorkspace=false
            this.render()
        }
    }

    private async openWorkspaceTerminal(project:ArwProject,workspace:Workspace):Promise<BaseTerminalTabComponent<any>|undefined>{
        const source=this.source
        if(!source?.profile||!this.profiles)return
        const split=this.app.getParentTab(source)
        const panes=split?.getAllTabs()??[]
        const existing=panes.find(pane=>workspaceTerminalId(pane)===project.id)??panes.find(pane=>{
            if(workspaceTerminalId(pane))return false
            const binding=this.registry?.get?.(pane as BaseTerminalTabComponent<any>)
            return binding?.workspace?.root===workspace.root&&binding.workspace.kind===workspace.kind&&
                binding.workspace.identityKey===workspace.identityKey&&!binding.terminal.profile?.options?.env?.ARW_WORKSPACE_ROOT
        })
        if(existing){
            if(isSshTab(existing)&&(!existing.session?.open||!existing.sshSession?.open)){
                existing.profile=restoredWorkspaceProfile({...existing.profile,options:{...existing.profile.options,arwWorkspace:{root:workspace.root,mode:'files'}}})
                await existing.reconnect()
                if(!existing.session?.open||!existing.sshSession?.open)throw new Error(t('SSH 会话已断开'))
            }
            return existing as BaseTerminalTabComponent<any>
        }

        const options={...source.profile.options,arwProjectWorkspaceId:project.id}
        if(source.profile.type==='ssh'){
            // Replace any inherited recovery directory before Tabby starts this shell.
            options.arwWorkspace={root:workspace.root,mode:'files'}
            options.scripts=restoredWorkspaceProfile({...source.profile,options}).options.scripts
        }else{
            options.cwd=workspace.root
            if(isWslTerminal(source))options.args=wslDirectoryArguments(options.args??[],workspace.root)
        }
        const profile={...source.profile,options}
        if(split&&this.tabs){
            const parameters=await this.profiles.newTabParametersForProfile(profile)
            if(!parameters)throw new Error(t('无法创建工作区终端'))
            const resolved=parameters.inputs?.profile??profile
            parameters.inputs={...parameters.inputs,profile:{...resolved,options:{...resolved.options,arwProjectWorkspaceId:project.id,
                ...(source.profile.type==='ssh'?{arwWorkspace:options.arwWorkspace,scripts:options.scripts}:{})}}}
            const terminal=this.tabs.create(parameters) as BaseTerminalTabComponent<any>
            try {
                await split.add(terminal,source,'r')
            }catch(error){
                terminal.destroy()
                throw error
            }
            return terminal
        }
        const opened=await this.profiles.openNewTabForProfile(profile)
        if(!opened)throw new Error(t('无法创建工作区终端'))
        const terminal=(opened as SplitTabComponent).getFocusedTab?.() as BaseTerminalTabComponent<any>??opened as BaseTerminalTabComponent<any>
        return terminal
    }

    async removeProject (project: ArwProject, event?: Event): Promise<void> {
        event?.stopPropagation()
        if(this.switchingWorkspace)return
        if(this.terminalMode)return
        const base = this.selection?.workspace
        if (!base || !this.projectStore) return
        const tab=this.activeTab
        await this.projectStore.remove(this.projectContext(base), project)
        if(tab!==this.activeTab)return
        this.loadProjects(base)
        this.render()
    }
    async launchProject (project: ArwProject, event?: Event): Promise<void> {
        event?.stopPropagation()
        if(this.terminalMode||this.switchingWorkspace||this.activeProject!==project.id)return
        const selectedAgentId=this.projectAgentId(project)||undefined
        if(!selectedAgentId||!this.aiAgents.some(agent=>agent.id===selectedAgentId)){
            this.error=t('请先为此工作区选择 AI');this.render();return
        }
        const workspace = this.savedWorkspace(project)
        if (!workspace) return
        const tab=this.activeTab,request=this.projectSelectionRequest,selection=this.selection
        if(!selection)return
        if (workspace.kind === 'remote' && this.projectStore) {
            try { await this.projectStore.open(project,workspace,selection.remote,selection.sourceTerminal??selection.terminal) }
            catch (error) { if(tab===this.activeTab){this.error=t`工作区转发开启失败：${String(error)}`;this.render()}return }
            if (!this.projectStore.connection(project.id)) return
        }
        if(tab!==this.activeTab||request!==this.projectSelectionRequest||this.switchingWorkspace||this.terminalMode)return
        await this.ai.launchConfigured({ ...selection, workspace },selectedAgentId)
    }
    get visibleNodes (): TreeNode[] {
        const query=this.filterText.trim().toLocaleLowerCase()
        if(!query)return this.nodes
        const matches=new Set<number>()
        this.nodes.forEach((node,index)=>{
            if(!node.path.toLocaleLowerCase().includes(query))return
            matches.add(index)
            let depth=node.depth
            for(let parent=index-1;parent>=0&&depth>0;parent--){if(this.nodes[parent].depth<depth){matches.add(parent);depth=this.nodes[parent].depth}}
        })
        return this.nodes.filter((_,index)=>matches.has(index))
    }
    get changeCount (): number { return this.gitGroups.reduce((sum,group)=>sum+group.changes.length,0) }
    filteredChanges(changes:GitChange[]):GitChange[]{const query=this.filterText.trim().toLocaleLowerCase();return query?changes.filter(change=>change.path.toLocaleLowerCase().includes(query)):changes}
    async launchTerminalAgent():Promise<void>{
        const source=this.source,selection=this.selection
        const target=source&&terminalCommandTarget(source)
        if(!target||!selection?.workspace||this.terminalModeSwitching)return
        const workspace={...selection.workspace,id:target.id}
        await this.ai.launchConfigured({...selection,workspace,terminalMode:true},this.aiAgents[0]?.id)
    }
    async toggleTerminalMode (): Promise<void> {
        const terminal=this.source,selection=this.selection
        if(!terminal||!selection?.workspace||this.terminalModeSwitching||this.switchingWorkspace)return
        const enable=!this.terminalMode
        if(enable&&(!terminal.session?.open||terminal.alternateScreenActive)){
            this.error=t('请回到 shell 命令提示符后重试。');this.render();return
        }
        this.terminalModeSwitching=true
        try{
            setTerminalCommandMode(terminal,enable,this.terminalShell)
            if(enable)await this.projectStore?.openTerminal(terminal,selection.workspace,selection.remote)
        }catch(error){
            if(this.source===terminal)this.error=String(error)
        }finally{
            this.terminalModeSwitching=false
            if(this.source===terminal){
                this.loadProjects(this.selection?.workspace)
                this.rememberBrowsing()
            }
            this.render()
        }
    }
    private rememberIfTabbed ():void{
        this.saveActiveState(false)
    }
    private rememberBrowsing():void{
        this.saveActiveState()
    }
    commitMessage (repository:GitRepositoryView): string { return this.commitMessages.get(repository.root) ?? '' }
    setCommitMessage (repository:GitRepositoryView, value:string): void {
        this.commitMessages.set(repository.root,value)
        this.rememberIfTabbed()
    }
    private git (repository:GitRepositoryView): RemoteGit { return workspaceGit(repository.workspace) }
    private async gitOperation (repository:GitRepositoryView, operation:()=>Promise<void>, message?:string, quiet=false): Promise<void> {
        if(repository.busy)return
        const version=this.version
        repository.busy=true;if(!quiet){repository.error='';repository.message=undefined;this.gitNoticeByRoot.delete(repository.root)}this.render()
        try { await operation(); if(message&&!quiet){repository.message=message;if(version===this.version&&this.repositories.includes(repository))this.gitNoticeByRoot.set(repository.root,{error:'',message})} }
        catch(error){logOperation(message??'Git 操作',{root:repository.root,background:quiet,error:String(error)});if(!quiet){repository.error=describeGitOperationError(error);if(version===this.version&&this.repositories.includes(repository))this.gitNoticeByRoot.set(repository.root,{error:repository.error});this.render()}}
        finally{
            if(version===this.version&&this.repositories.includes(repository)){
                try{
                    const changes=await this.git(repository).status()
                    if(version===this.version&&this.repositories.includes(repository))this.applyGitChanges(repository,changes)
                }catch(error){if(!quiet)repository.error=String(error)}
            }
            repository.busy=false;this.render()
        }
    }
    async stageChange (change:GitChange, repository:GitRepositoryView): Promise<void> {
        if(isGitConflict(change)){
            const choice=await this.platform.showMessageBox({type:'warning',message:t('已解决冲突并保存文件？'),
                detail:change.path,buttons:[t('取消'),t('标记为已解决')],defaultId:0,cancelId:0})
            if(choice.response!==1||!this.repositories.includes(repository))return
        }
        await this.gitOperation(repository,()=>this.git(repository).stage([change]))
    }
    async unstageChange (change:GitChange, repository:GitRepositoryView): Promise<void> {
        await this.gitOperation(repository,()=>this.git(repository).unstage([change]))
    }
    async stageAll (repository:GitRepositoryView): Promise<void> {
        const changes=repository.groups.find(group=>!group.staged&&!group.conflict)?.changes??[]
        if(!changes.length)return
        await this.gitOperation(repository,()=>this.git(repository).stage(changes))
    }
    async unstageAll (repository:GitRepositoryView): Promise<void> {
        const changes=repository.groups.find(group=>group.staged)?.changes??[]
        if(!changes.length)return
        await this.gitOperation(repository,()=>this.git(repository).unstage(changes))
    }
    async discardChanges (repository:GitRepositoryView, change?:GitChange): Promise<void> {
        if(repository.busy)return
        const changes=change?[change]:(repository.groups.find(group=>!group.staged&&!group.conflict)?.changes??[])
        if(!changes.length)return
        if(changes.some(isGitConflict)){repository.error=t('冲突文件需要先解决冲突，不能直接还原。');this.render();return}
        const version=this.version
        repository.busy=true;this.render()
        try{
            const untracked=changes.filter(entry=>entry.index==='?').length
            const confirmation=await this.platform.showMessageBox({type:'warning',
                message:change?t`还原“${change.path}”的未暂存更改？`:t`还原 ${changes.length} 个文件的未暂存更改？`,
                detail:t`已暂存内容会保留。${untracked?t`其中 ${untracked} 个未跟踪文件会被永久删除。`:''}此操作无法撤销。`,
                buttons:[t('取消'),t('还原更改')],defaultId:0,cancelId:0})
            if(confirmation.response!==1||version!==this.version||!this.repositories.includes(repository))return
            repository.busy=false
            await this.gitOperation(repository,()=>this.git(repository).discard(changes),t('已还原未暂存更改'))
        }catch(error){repository.error=String(error)}
        finally{repository.busy=false;this.render()}
    }
    async commit (repository:GitRepositoryView): Promise<void> {
        const message=this.commitMessage(repository)
        if(!message.trim()||repository.busy)return
        if(repository.groups.some(group=>group.conflict)){repository.error=t('请先解决所有合并冲突。');this.render();return}
        if(!(repository.groups.find(group=>group.staged)?.changes.length??0)){
            repository.error=t('请先暂存需要提交的更改。')
            this.gitNoticeByRoot.set(repository.root,{error:repository.error});this.render();return
        }
        await this.gitOperation(repository,async()=>{
            const git=this.git(repository)
            await git.commit(message)
            this.commitMessages.delete(repository.root)
            await this.loadGitInspector(repository)
        },t('已提交'))
    }
    fileIcon(node:TreeNode):string{
        if(node.directory)return 'file-icon folder-icon'
        const extension=node.name.split('.').pop()?.toLowerCase()
        if(['ts','tsx','js','jsx','py','rs','go','java','css','html','vue','sh'].includes(extension??''))return 'far fa-file-code file-icon code-icon'
        if(['json','yaml','yml','toml','ini','conf'].includes(extension??''))return 'fas fa-sliders-h file-icon config-icon'
        if(['png','jpg','jpeg','gif','svg','webp'].includes(extension??''))return 'far fa-file-image file-icon image-icon'
        return 'far fa-file-alt file-icon'
    }
    private get source () { return this.selection?.sourceTerminal ?? this.selection?.terminal }
    get canForward (): boolean { return Boolean(this.selection?.workspace?.kind === 'remote' && this.source && isSshTab(this.source)) }
    get forwarded (): boolean { return Boolean(this.canForward && this.forwarding.state(this.source as any, this.selection!.workspace!.root)) }
    get forwardingBusy (): boolean { return Boolean(this.canForward && this.forwarding.busy(this.source as any)) }
    private stopForwarding (): void { if (this.canForward) void this.forwarding.disable(this.source as any) }
    private rebindCurrentRemoteSession():void{
        const selection=this.selection,selected=selection?.terminal
        const terminal=selected&&isSshTab(selected)?selected:selection?.sourceTerminal??selected
        if(selection?.workspace?.kind!=='remote'||!terminal||!isSshTab(terminal))return
        const remote=terminal.sshSession
        if(!remote?.open)return
        const identity=JSON.stringify([remote.profile.id??null,remote.profile.options.host,remote.profile.options.port??22,
            remote.authUsername??remote.profile.options.user??''])
        if(!selection.workspace.identityKey||selection.workspace.identityKey!==identity)return
        const current=this.browserWorkspace??selection.workspace
        const base={...remoteWorkspace(remote,selection.workspace.root),id:selection.workspace.id}
        this.selection={...selection,remote,workspace:base}
        if(this.browserWorkspace)this.browserWorkspace={...remoteWorkspace(remote,current.root),id:current.id}
        this.error=''
        this.disposeWorkspaceWatch();this.watchWorkspace()
    }
    async refreshCurrentView ():Promise<void> {
        const request=++this.manualRefreshRequest
        this.manualRefreshing=true;this.render()
        try{
            this.rebindCurrentRemoteSession()
            const selection=this.selection,source=selection?.sourceTerminal??selection?.terminal
            if(selection?.workspace?.kind==='remote'&&selection.remote?.open&&this.projectStore){
                for(const project of this.projects){
                    if(!this.projectStore.hasAiUsers(project.id))continue
                    const workspace=this.savedWorkspace(project)
                    if(workspace)await this.projectStore.open(project,workspace,selection.remote,source)
                }
            }
            if(request!==this.manualRefreshRequest)return
            if(this.mode==='git')await this.gitStatus()
            else await this.refresh()
            if(request!==this.manualRefreshRequest)return
            const workspace=this.browserWorkspace??this.selection?.workspace
            if(workspace)await refreshOpenedWorkspaceFiles(this.app,workspace)
        }finally{
            if(request===this.manualRefreshRequest){this.manualRefreshing=false;this.render()}
        }
    }
    async refresh (background=false): Promise<void> {
        const workspace = this.browserWorkspace ?? this.selection?.workspace
        this.loadProjects(this.selection?.workspace)
        if(!this.browserWorkspace)await this.showWorkspace(workspace,background)
        else await this.refreshFiles({background})
    }
    private async refreshFiles (options:{preserveError?:boolean; background?:boolean}={}): Promise<void> {
        const workspace=this.browserWorkspace
        if(!workspace)return
        // Watch notifications must not cancel a foreground read that owns the loading state.
        if(options.background&&this.loading)return
        const version=this.version,request=++this.treeRequest,path=this.relativePath||'.'
        this.treeAbort?.abort()
        const controller=new AbortController();this.treeAbort=controller
        const active=()=>!controller.signal.aborted&&version===this.version&&request===this.treeRequest&&this.browserWorkspace===workspace&&(this.relativePath||'.')===path
        const previous=new Map(this.nodes.map(node=>[node.path,node]))
        const expansionState=this.nodes.map(node=>[node.path,!!node.expanded,!!node.loading])
        const requestError=this.error
        const readDirectory=limitConcurrency(4)
        if(!options.background){this.loading=true;if(!options.preserveError)this.error='';this.directoryListings.clear();this.render()}
        const load=async(path:string,depth:number):Promise<TreeNode[]>=>{
            const entries=await readDirectory(()=>active()?workspace.list(path,controller.signal):Promise.resolve([]))
            if(!active())return []
            if(entries.length>2000&&!options.background)this.error=t('此目录超过 2000 项，仅显示前 2000 项')
            const nodes:TreeNode[]=entries.slice(0,2000).map(entry=>{
                const old=previous.get(entry.path),node:TreeNode={...entry,depth,expanded:entry.directory&&old?.expanded}
                return node
            })
            const children=new Map<TreeNode,TreeNode[]>()
            await Promise.all(nodes.filter(node=>node.expanded).map(async node=>{
                children.set(node,await load(node.path,depth+1))
            }))
            return active()?nodes.flatMap(node=>[node,...(children.get(node)??[])]):[]
        }
        try{
            const nodes=await load(path,0)
            const unchanged=!options.background||JSON.stringify(expansionState)===JSON.stringify(this.nodes.map(node=>[node.path,!!node.expanded,!!node.loading]))
            if(active()&&unchanged){
                const visible=(entries:TreeNode[])=>entries.map(node=>[node.name,node.path,node.directory,node.symlink,node.depth,!!node.expanded])
                if(!options.background||JSON.stringify(visible(this.nodes))!==JSON.stringify(visible(nodes))){
                    this.nodes=nodes;this.directoryListings.clear();this.rememberBrowsing();if(options.background)this.render()
                }
            }
        }
        catch(error){
            // SFTP can reject just before Tabby reports the shell disconnect.
            // Let that event invalidate this read before publishing a stale error.
            if(active()&&!options.background&&workspace.kind==='remote'){
                await new Promise(resolve=>setTimeout(resolve,150))
            }
            if(active()){
                logOperation('读取工作区目录',{root:workspace.root,background:!!options.background,error:String(error)})
                if(!options.background)this.error=String(error)
            }
        }
        finally{
            if(active()&&!options.background){this.loading=false;if(options.preserveError&&!this.nodes.length&&requestError)this.error=requestError;this.ensureGitScan()}
            controller.abort()
            if(this.treeAbort===controller)this.treeAbort=undefined
            if(!options.background)this.render()
        }
    }
    private currentDirectoryWorkspace (): Workspace|undefined {
        const workspace=this.browserWorkspace??this.selection?.workspace
        if(!workspace||!this.relativePath)return workspace
        return workspace.kind==='remote'&&this.selection?.remote ? remoteWorkspace(this.selection.remote,this.breadcrumb)
            : workspace.kind==='local' ? terminalLocalWorkspace(this.breadcrumb,this.source??undefined) : undefined
    }
    private currentGitScope (): string {
        const workspace=this.browserWorkspace??this.selection?.workspace
        return `${workspace?.kind}:${workspace?.host}:${this.breadcrumb}`
    }
    private gitScopeBelongsHere (scope?:string): boolean {
        if(!scope)return false
        const prefix=`${this.selection?.workspace?.kind}:${this.selection?.workspace?.host}:`
        return scope.startsWith(prefix)
    }
    showGit ():void { this.setMode('git') }
    get gitEmptyMessage ():string {
        return this.gitLoading?t('正在后台扫描当前目录…'):(this.gitScanCompleted&&this.gitScope===this.currentGitScope()?t('未检测到 Git 项目'):t('后台扫描尚未完成，可点击“刷新 Git”重试'))
    }
    cancelGitScan ():void {
        if(!this.gitLoading)return
        this.gitScanCompleted=false
        this.gitVersion++
        this.gitAbort?.abort();this.gitAbort=undefined;this.gitLoading=false
        this.gitScope=this.gitGroups.length&&this.gitScopeBelongsHere(this.gitScope)?this.gitScope:this.currentGitScope()
        for(const repository of this.repositories){
            repository.loading=false;repository.inspectorPending=false
            repository.inspectorVersion=(repository.inspectorVersion??0)+1
        }
        this.gitNotice=t('扫描已取消，已发现的仓库已保留；切换目录或点击刷新可重新扫描。')
        this.render()
    }
    gitSetupMode:'init'|'clone'|null=null
    gitSetupName=''
    gitSetupEmail=''
    gitSetupUrl=''
    gitSetupDirectory=''
    gitSetupRoot=''
    gitSetupError=''
    gitSetupBusy=false
    gitSetupProgress=''
    private gitSetupController?:AbortController
    get canSetupGit ():boolean {
        return this.gitScanCompleted&&this.gitScope===this.currentGitScope()&&!this.gitLoading&&!this.error&&(this.currentDirectoryWorkspace()?.kind==='local'||this.canForward)
    }
    get currentDirectoryIsRepository():boolean {
        const workspace=this.currentDirectoryWorkspace()
        if(!workspace)return false
        const paths=workspacePath(workspace.kind)
        return this.repositories.some(repo=>paths.relative(workspace.root,repo.root)==='')
    }
    openGitSetup (mode:'init'|'clone'):void {
        if(!this.canSetupGit||this.gitSetupBusy||(mode==='init'&&this.currentDirectoryIsRepository))return
        this.gitSetupMode=mode;this.gitSetupRoot=this.breadcrumb;this.gitSetupError='';this.gitSetupProgress='';this.rememberIfTabbed();this.render()
    }
    closeGitSetup ():void {if(!this.gitSetupBusy){this.gitSetupMode=null;this.gitSetupError='';this.rememberIfTabbed();this.render()}}
    cancelGitSetup ():void {this.gitSetupController?.abort()}
    async submitGitSetup ():Promise<void> {
        if(this.gitSetupBusy||!this.gitSetupMode)return
        if(this.gitSetupMode==='init'&&this.currentDirectoryIsRepository){this.closeGitSetup();return}
        const workspace=this.currentDirectoryWorkspace(),remote=this.selection?.remote,tab=this.source
        if(!workspace||(workspace.kind==='remote'&&(!remote?.open||!tab||!isSshTab(tab)))||this.breadcrumb!==this.gitSetupRoot){this.gitSetupError=t('当前目录已变化，请重新打开表单');this.render();return}
        const version=this.version,tabKey=this.activeTab,scope=this.currentGitScope(),mode=this.gitSetupMode
        const controller=new AbortController();this.gitSetupController=controller
        let retained=false,closed:{unsubscribe():void}|undefined
        this.gitSetupBusy=true;this.gitSetupError='';this.gitSetupProgress=mode==='init'?t('正在初始化 Git…'):t('正在通过本地 Git 克隆…');this.rememberIfTabbed();this.render()
        try {
            const identity=validateGitIdentity({name:this.gitSetupName,email:this.gitSetupEmail,url:this.gitSetupUrl})
            if(workspace.kind==='remote'){remote!.ref();retained=true;closed=remote!.willDestroy$.subscribe(()=>controller.abort())}
            const root=workspace.kind==='local' ? await setupLocalGit(workspace,mode,{...identity,directory:this.gitSetupDirectory},{signal:controller.signal,
                report:message=>{if(tabKey===this.activeTab&&version===this.version){this.gitSetupProgress=message;this.render()}}})
                : mode==='init' ? await initializeRemoteGit(workspace,identity,controller.signal)
                : await this.tasks.clone(tab as SSHTabComponent,{id:workspace.id,root:workspace.root,host:workspace.host},{...identity,directory:cloneDirectory(identity.url,this.gitSetupDirectory)},controller.signal,
                    message=>{if(tabKey===this.activeTab&&version===this.version){this.gitSetupProgress=message;this.render()}})
            if(tabKey!==this.activeTab||version!==this.version||scope!==this.currentGitScope())return
            const backend=workspace.kind==='local'?terminalLocalWorkspace(root,this.source??undefined):remoteWorkspace(remote!,root)
            const repository:GitRepositoryView={workspace:backend,root,name:workspacePath(backend.kind).basename(root)||root,expanded:true,groups:[],error:'',count:0,loading:true,
                branch:'',branches:[],commits:[],inspector:'',inspectorLoading:false,inspectorError:''}
            this.invalidateGitScanCache(backend)
            this.repositories=[repository];this.gitWorkspace=backend;this.gitScope=scope;this.gitScanCompleted=true
            this.gitSetupMode=null;this.gitNotice='';this.gitSetupProgress=''
            try {
                const changes=await workspaceGit(backend,controller.signal).status()
                if(tabKey!==this.activeTab||version!==this.version||scope!==this.currentGitScope())return
                this.applyGitChanges(repository,changes)
                await this.loadGitInspector(repository,controller.signal)
            }catch(error){repository.error=redactSensitiveText(String(error))}
            finally{repository.loading=false}
        }catch(error){
            if(tabKey===this.activeTab&&version===this.version)this.gitSetupError=controller.signal.aborted?t('操作已取消，请检查目标目录的实际状态后再重试。'):redactSensitiveText(error instanceof Error?error.message:String(error))
        }finally{
            closed?.unsubscribe();if(retained)remote!.unref()
            if(this.gitSetupController===controller)this.gitSetupController=undefined
            if(tabKey===this.activeTab&&version===this.version)this.gitSetupBusy=false
            this.render()
        }
    }
    private async showWorkspace (workspace?: Workspace,background=false): Promise<void> {
        this.fileScrollRestoring=true
        this.fileSelection.clear();this.renamingPath=null
        this.treeAbort?.abort()
        this.rememberWorkspaceFilter()
        this.rememberWorkspaceTree()
        const saved=workspace&&this.activeTab?this.workspaceTrees.get(this.activeTab)?.get(this.workspaceTreeKey(workspace)):undefined
        this.closeDirectoryCandidates()
        this.directoryListings.clear()
        this.directoryDraft=null
        this.browserWorkspace=workspace
        const display=workspace?this.updateDirectoryDisplay(workspace):Promise.resolve()
        this.filterText=workspace&&this.activeTab?this.workspaceFilters.get(this.activeTab)?.get(this.workspaceTreeKey(workspace))??'':''
        this.gitAbort?.abort();this.gitLoading=false;this.gitScope=undefined;this.gitScanCompleted=false;this.gitNotice='';this.gitSetupMode=null;this.gitSetupError=''
        const version = ++this.version
        this.error = ''; this.nodes = []; this.relativePath = ''; this.gitGroups=[];this.repositories=[];this.gitNotice='';this.gitWorkspace=undefined;this.loading = Boolean(workspace)
        this.render()
        if (!workspace) return
        this.ensureGitScan()
        if(saved){
            this.nodes=saved.nodes.map(node=>({...node,loading:false}));this.relativePath=saved.relativePath;this.loading=false
            await display
            if(version!==this.version)return
            this.loadProjects(this.selection?.workspace);this.rememberBrowsing();this.render();this.restoreFileScroll()
            // Cached panes can be activated immediately; revalidate the tree in the background.
            void this.refreshFiles({background:true})
            return
        }
        try {
            const [files] = await Promise.all([workspace.list('.'),display])
            if (version !== this.version) return
            this.directoryListings.set(workspace.root,{expires:Date.now()+5000,files:Promise.resolve(files)})
            this.nodes = files.slice(0,2000).map(file => ({ ...file, depth:0 }))
            this.loadProjects(this.selection?.workspace);this.rememberBrowsing()
            if (files.length>2000) this.error = t('此目录超过 2000 项，仅显示前 2000 项')
        } catch (error) {
            logOperation('打开工作区目录',{root:workspace.root,background,error:String(error)})
            // A directory chosen in Remote Hosts is the initial (background) load of a new tab.
            const requested = workspace.kind==='remote' && this.source?.profile?.options?.arwWorkspace?.root===workspace.root
            if (version===this.version && (!background || requested)) {
                this.error = redactSensitiveText(String(error))
            }
        }
        finally { if (version===this.version) this.loading = false; this.render();this.restoreFileScroll() }
    }
    private copyHostKey(workspace:Workspace):string {
        const remote=this.selection?.remote
        return workspace.kind==='local'?'local':JSON.stringify([workspace.host,remote?.profile.options.port??22,remote?.authUsername??remote?.profile.options.user??''])
    }
    private async pasteIntoWorkspace(workspace:Workspace,directory:string):Promise<void> {
        const source=copiedWorkspaceItem()
        if(!source||source.busy)return
        const hostKey=this.copyHostKey(workspace),remote=this.selection?.remote
        source.busy=true
        const pending=[...(source.paths??[source.path])]
        try{
            await this.runFileAction(workspace,'paste',pending,directory,async path=>{
                await pasteWorkspaceItem({...source,path},workspace,directory,hostKey,remote,undefined,this.transferProgress)
                pending.shift()
                if(!pending.length)clearWorkspaceClipboard(source)
                else {source.paths=pending;source.path=pending[0]}
            },this.version,true,source.cut)
        }finally{source.busy=false}
    }
    private clipboardMenuItems(workspace:Workspace,node?:TreeNode,selected:TreeNode[]=[]){
        const source=copiedWorkspaceItem()
        if(!source){
            if(!node)return []
            const enabled=!this.fileActionBusy&&selected.every(item=>!item.symlink&&!item.loading)
            return [
                {label:t('复制'),enabled,click:()=>this.copySelected(node)},
                {label:t('剪切'),enabled,click:()=>this.copySelected(node,true)},
            ]
        }
        const items=[]
        if(!node?.symlink&&!node?.loading&&canPasteWorkspaceItem(source,workspace,this.copyHostKey(workspace))){
            const directory=this.targetDirectory(workspace,node)
            items.push({label:t('粘贴'),enabled:!this.fileActionBusy&&!source.busy,click:()=>this.pasteIntoWorkspace(workspace,directory)})
        }
        items.push({label:t('取消粘贴'),enabled:!source.busy,click:()=>{
            if(source.busy)return
            clearWorkspaceClipboard(source)
            this.render()
        }})
        return items
    }
    showBackgroundContextMenu(event:MouseEvent):void {
        event.preventDefault();event.stopPropagation()
        const workspace=this.browserWorkspace??this.selection?.workspace
        if(!workspace)return
        const items=[...this.createMenuItems(workspace,this.relativePath||'.'),...this.clipboardMenuItems(workspace)]
        this.platform.popupContextMenu(items,event)
    }
    private downloadingNodes=new WeakSet<TreeNode>()
    showNodeContextMenu (node:TreeNode, event:MouseEvent):void {
        event.preventDefault();event.stopPropagation()
        const selected=this.selectedItems(node)
        this.render()
        const workspace=this.browserWorkspace??this.selection?.workspace,remote=this.selection?.remote
        const items:Array<{label:string;enabled?:boolean;click:()=>void|Promise<void>}>=[{
            label:t('复制路径'),
            click:()=>{const path=workspace?workspacePath(workspace.kind).resolve(workspace.root,node.path):node.path;this.platform.setClipboard({text:path});this.notifications.info(t('路径已复制'))},
        }]
        if(workspace){
            if(!node.symlink&&!node.loading)items.push(...this.createMenuItems(workspace,node.directory?node.path:workspacePath(workspace.kind).dirname(node.path)))
            items.unshift(...this.clipboardMenuItems(workspace,node,selected))
            items.push({label:t('删除'),enabled:!this.fileActionBusy,click:()=>this.deleteSelected(node)})
            items.push({label:t('重命名'),enabled:selected.length===1&&!this.fileActionBusy,click:()=>this.beginRename(node)})
        }
        if(workspace?.kind==='local'&&!this.terminalMode)items.unshift({
            label:t('上传至…'),enabled:!this.uploadBusy&&selected.every(item=>!item.symlink&&!item.loading),
            click:()=>this.openUpload(workspace,selected),
        })
        if(workspace&&node.directory){
            const root=workspacePath(workspace.kind).resolve(workspace.root,node.path)
            items.unshift({
                label:t('添加到工作区'),
                enabled:!!this.projectStore&&!!this.selection?.workspace&&!this.terminalMode&&!node.symlink&&!node.loading,
                click:async()=>{
                    try{await this.addProject(root)}
                    catch(error){this.error=String(error);this.render()}
                },
            })
        }
        if(workspace?.kind==='remote'&&remote)items.unshift({
            label:t('下载至…'),
            enabled:remote.open&&!node.symlink&&!node.loading&&!this.downloadingNodes.has(node),
            click:async()=>{
                if(this.downloadingNodes.has(node))return
                this.downloadingNodes.add(node)
                try{await downloadSftpItem(remote,workspace,node.path,this.platform,this.notifications)}
                finally{this.downloadingNodes.delete(node)}
            },
        })
        this.platform.popupContextMenu(items,event)
    }
    async clickNode (node:TreeNode,event:MouseEvent):Promise<void> {
        if(this.renamingPath===node.path)return
        this.fileSelection.select(node.path,this.visibleNodes.map(item=>item.path),event.ctrlKey||event.metaKey,event.shiftKey)
        this.render()
        if(event.ctrlKey||event.metaKey||event.shiftKey)return
        if(node.symlink){this.error=t('符号链接不支持在文件浏览器中打开：')+node.path;this.render();return}
        if(node.directory){if(event.detail<2)await this.toggle(node)}
        else await this.open(node)
    }
    private fileOpenRequest=0
    trackFile(_index:number,node:TreeNode):string{return node.path}
    async open (node: TreeNode): Promise<void> {
        const workspace = this.browserWorkspace ?? this.selection?.workspace
        if (!workspace || (node.loading && !node.directory)) return
        if(node.symlink){this.error=t('符号链接不支持在文件浏览器中打开：')+node.path;this.render();return}
        if (!node.directory) {
            // Size checks can finish in the opposite order to successive clicks.
            const request=++this.fileOpenRequest
            if(workspace.fileSize){
                const tab=this.activeTab
                try {checkFileReadSize(workspace.kind,await workspace.fileSize(node.path,AbortSignal.timeout(15000)))}
                catch(error){
                    if(request===this.fileOpenRequest&&tab===this.activeTab){this.error=redactSensitiveText(String(error));this.render()}
                    return
                }
                if(request!==this.fileOpenRequest||tab!==this.activeTab||workspace!==(this.browserWorkspace??this.selection?.workspace))return
            }
            this.rememberBrowsing()
            const kind=previewKind(node.path)
            try{
                if(kind==='image'||kind==='pdf'){
                    const paths=workspacePath(workspace.kind),parent=paths.dirname(node.path)
                    const imagePaths=this.nodes.filter(entry=>!entry.directory&&previewKind(entry.path)==='image'&&paths.dirname(entry.path)===parent).map(entry=>entry.path)
                    await openFilePane(this.app,{type:ArwPreviewComponent,inputs:{workspace,filePath:node.path,imagePaths}},this.source,this.config?.store.omw?.fileLayout,this.tabs)
                }else await openFilePane(this.app,{type:ArwEditorComponent,inputs:{
                    workspace,filePath:node.path,viewOnly:false,renderOnOpen:false,
                }},this.source,this.config?.store.omw?.fileLayout,this.tabs)
            }catch(error){this.error=redactSensitiveText(error instanceof Error?error.message:String(error));this.render()}
            return
        }
        await this.enter(node)
    }
    private async enter (node: TreeNode): Promise<void> {
        this.fileScrollRestoring=true
        this.fileSelection.clear();this.renamingPath=null
        this.treeAbort?.abort()
        const workspace = this.browserWorkspace ?? this.selection?.workspace
        if (!workspace || !node.directory) return
        const version = ++this.version
        node.loading = true
        this.render()
        try {
            const children = await workspace.list(node.path)
            if(version!==this.version || this.browserWorkspace!==workspace) return
            this.nodes = children.slice(0,2000).map(file=>({...file,depth:0}))
            this.relativePath = node.path
            this.loadProjects(this.selection?.workspace);this.rememberBrowsing()
            this.resetGitBrowser();this.gitNotice='';this.gitSetupMode=null;this.gitSetupError=''
            this.ensureGitScan()
            this.error = ''
            if(children.length>2000)this.error=t('此目录超过 2000 项，仅显示前 2000 项')
        } catch(error){ if(version===this.version)this.error=String(error) }
        finally{node.loading=false;if(version===this.version)this.loading=false;this.render();this.restoreFileScroll()}
    }
    async toggle (node: TreeNode): Promise<void> {
        const workspace = this.browserWorkspace ?? this.selection?.workspace
        if (!workspace || !node.directory || node.loading) return
        const index = this.nodes.indexOf(node)
        if(index<0)return
        if (node.expanded) {
            let end=index+1; while(end<this.nodes.length && this.nodes[end].depth>node.depth) end++
            this.nodes.splice(index+1,end-index-1); node.expanded=false; this.rememberBrowsing();this.render();return
        }
        const version = this.version; node.loading = true; this.render()
        try {
            const children = await workspace.list(node.path)
            if(version!==this.version || this.browserWorkspace!==workspace || !this.nodes.includes(node)) return
            this.nodes.splice(this.nodes.indexOf(node)+1,0,...children.slice(0,2000).map(file=>({...file,depth:node.depth+1})))
            node.expanded=true
            this.rememberBrowsing()
            if(children.length>2000)this.error=t('子目录超过 2000 项，仅显示前 2000 项')
        } catch(error){ if(version===this.version)this.error=String(error) }
        finally{node.loading=false;this.render()}
    }
    get parentPath (): string {
        return parentWorkspacePath(this.relativePath,(this.browserWorkspace??this.selection?.workspace)?.kind??'local')
    }
    get breadcrumb (): string {
        const workspace=this.browserWorkspace??this.selection?.workspace,root=workspace?.root??''
        return this.relativePath?workspacePath(workspace?.kind??'local').join(root,this.relativePath):root
    }
    async up (): Promise<void> {
        this.fileScrollRestoring=true
        this.fileSelection.clear();this.renamingPath=null
        const workspace = this.browserWorkspace ?? this.selection?.workspace
        if (!workspace || !this.relativePath) return
        this.treeAbort?.abort()
        const version = ++this.version
        this.loading = true
        this.render()
        try {
            const path = this.parentPath || '.'
            const files = await workspace.list(path)
            if (version !== this.version || this.browserWorkspace !== workspace) return
            this.nodes = files.slice(0,2000).map(file => ({ ...file, depth:0 }))
            this.error = ''
            this.relativePath = path === '.' ? '' : this.parentPath
            this.loadProjects(this.selection?.workspace);this.rememberBrowsing()
            this.resetGitBrowser();this.gitNotice='';this.gitSetupMode=null;this.gitSetupError=''
            this.ensureGitScan()
            if (files.length > 2000) this.error = t('此目录超过 2000 项，仅显示前 2000 项')
        } catch (error) { if (version === this.version) this.error = String(error) }
        finally { if (version === this.version) this.loading = false; this.render();this.restoreFileScroll() }
    }
    private repositoryKey(root:string):string{return `${this.selection?.workspace?.kind}:${this.selection?.workspace?.host}:${root}`}
    private resetGitBrowser():void{
        this.gitNeedsScan=true;this.gitVersion++;this.gitScan=undefined
        this.gitAbort?.abort();this.gitAbort=undefined;this.gitScope=undefined;this.gitScanCompleted=false;this.gitLoading=false
        this.repositories=[];this.gitGroups=[]
    }
    toggleRepository(repository:GitRepositoryView):void{
        repository.expanded=!repository.expanded
        this.collapsed.set(this.repositoryKey(repository.root),!repository.expanded)
        this.rememberBrowsing()
    }
    trackRepository(_index:number,repository:GitRepositoryView):string{return `${repository.workspace.kind}:${repository.workspace.host}:${repository.root}`}
    trackChange(_index:number,change:GitChange):string{return change.path}
    trackGitGroup(index:number):number{return index}
    showInspector (repository:GitRepositoryView, inspector:'history'|'branches'|''):void{
        repository.inspector=repository.inspector===inspector?'':inspector;this.rememberIfTabbed();this.render()
    }
    trackCommit (_index:number,commit:GitCommit):string{return commit.hash}
    trackBranch (_index:number,branch:GitBranch):string{return branch.name}
    commitDate (commit:GitCommit):string{
        const date=new Date(commit.date)
        return Number.isNaN(date.getTime())?commit.date:date.toLocaleDateString()
    }
    showCommitContextMenu(commit:GitCommit,event:MouseEvent):void {
        event.preventDefault();event.stopPropagation()
        this.platform.popupContextMenu([
            {label:t('复制提交文本'),click:()=>{this.platform.setClipboard({text:commit.subject})}},
            {label:t('复制提交哈希'),click:()=>{this.platform.setClipboard({text:commit.hash})}},
        ],event)
    }
    async openCommit (repository:GitRepositoryView, commit:GitCommit):Promise<void>{
        repository.commitDetails??=new Map()
        const existing=repository.commitDetails.get(commit.hash)
        if(existing){existing.expanded=!existing.expanded;this.render();return}
        const detail={expanded:true,loading:true,files:[] as CommitFileDiff[]}
        repository.commitDetails.set(commit.hash,detail)
        repository.error='';this.render()
        try { detail.files=commitFileDiffs(await this.git(repository).showCommit(commit.hash)) }
        catch(error){repository.error=String(error);repository.commitDetails.delete(commit.hash)}
        finally{detail.loading=false;this.render()}
    }
    async openCommitFile(repository:GitRepositoryView,commit:GitCommit,file:CommitFileDiff):Promise<void>{
        try {
            await openFilePane(this.app,{type:ArwEditorComponent,inputs:{workspace:repository.workspace,filePath:`${commit.shortHash} ${file.path}`,readonly:true,diffPatch:file.patch,
                diffLabel:t('父提交 → 当前提交'),diffDescription:`${commit.hash}\n${commit.author} · ${commit.date}\n${commit.subject}`}},this.source,this.config?.store.omw?.fileLayout,this.tabs)
        } catch(error){repository.error=String(error);this.render()}
    }
    async switchBranch (repository:GitRepositoryView, branch:GitBranch):Promise<void>{
        if(repository.busy||branch.current)return
        const version=this.version,tab=this.activeTab
        repository.busy=true;this.render()
        try {
            if(await this.git(repository).workingChangeCount()) {
                const confirmation=await this.platform.showMessageBox({type:'warning',message:t`切换到分支 ${branch.name}？`,detail:t('未提交的改动会在可以保留时带到目标分支；如果目标分支会覆盖这些文件，Git 将拒绝切换。'),buttons:[t('取消'),t('切换')],defaultId:0,cancelId:0})
                if(tab!==this.activeTab||version!==this.version||!this.repositories.includes(repository))return
                if(confirmation.response!==1)return
            }
        } catch(error){if(tab===this.activeTab){repository.error=String(error);this.render()}return}
        finally{if(tab===this.activeTab){repository.busy=false;this.render()}}
        if(tab!==this.activeTab||version!==this.version||!this.repositories.includes(repository))return
        await this.gitOperation(repository,async()=>{
            await this.git(repository).switchBranch(branch.name)
            await this.loadGitInspector(repository)
        },t`已切换到 ${branch.name}`)
    }
    private async loadGitInspector (repository:GitRepositoryView, signal?:AbortSignal,quiet=false):Promise<void>{
        const git=workspaceGit(repository.workspace,signal,true)
        const version=(repository.inspectorVersion??0)+1
        repository.inspectorVersion=version;repository.inspectorPending=true;this.render()
        const [branches,commits,sync]=await Promise.allSettled([git.branches(signal),git.history(50,signal),readGitSyncState(git)])
        if(signal?.aborted||repository.inspectorVersion!==version||!this.repositories.includes(repository))return
        repository.inspectorPending=false
        if(branches.status==='fulfilled'){
            repository.branches=branches.value;repository.branch=branches.value.find(branch=>branch.current)?.name??t('游离 HEAD')
        }
        if(commits.status==='fulfilled')repository.commits=commits.value
        repository.syncState=sync.status==='fulfilled'?sync.value:undefined
        if(!quiet)repository.syncError=sync.status==='rejected'?redactSensitiveText(String(sync.reason)):undefined
        if(commits.status==='fulfilled'){
            try{
                const history=await readCommitSyncHistory(git,commits.value,repository.syncState,repository.pushedCommits,repository.pulledCommits)
                if(signal?.aborted||repository.inspectorVersion!==version||!this.repositories.includes(repository))return
                repository.commits=history
            }catch(error){
                if(signal?.aborted||repository.inspectorVersion!==version||!this.repositories.includes(repository))return
                repository.commits=commits.value.map(commit=>({...commit,syncStatus:'unknown'}))
                if(!quiet)repository.syncError=redactSensitiveText(String(error))
            }
        }
        if(!quiet)repository.inspectorError=[branches,commits].flatMap(result=>result.status==='rejected'?[String(result.reason)]:[]).join('\n')
        this.render()
    }
    private applyGitChanges(entry:GitRepositoryView,changes:GitChange[]):void{
        const conflicts=changes.filter(isGitConflict)
        const regular=conflicts.length?changes.filter(change=>!isGitConflict(change)):changes
        entry.groups=[{title:t('已暂存'),staged:true,changes:regular.filter(change=>change.index!==' '&&change.index!=='?')},
            {title:t('工作区'),staged:false,changes:regular.filter(change=>change.working!==' ')}]
        if(conflicts.length)entry.groups.push({title:t('合并冲突'),staged:false,conflict:true,changes:conflicts})
        entry.count=entry.groups.reduce((sum,group)=>sum+group.changes.length,0)
        this.gitGroups=this.repositories.flatMap(repository=>repository.groups)
    }
    private gitCacheContext(workspace:Workspace):string {
        return `${workspace.kind}:${this.projectContext(workspace).host}`
    }
    private directoryContains(root:string,path:string,kind:Workspace['kind']):boolean {
        const child=kind==='remote'?posix.relative(root,path):relative(root,path)
        const separator=kind==='remote'?'/':sep
        return child!=='..'&&!child.startsWith(`..${separator}`)&&!(kind==='remote'?posix.isAbsolute(child):isAbsolute(child))
    }
    private reuseGitScan():boolean {
        const workspace=this.currentDirectoryWorkspace()
        if(!workspace)return false
        const context=this.gitCacheContext(workspace)
        const cached=[...this.gitScanCache.values()].filter(entry=>entry.context===context&&
            (entry.root===workspace.root||(entry.complete&&this.directoryContains(entry.root,workspace.root,workspace.kind))))
            .sort((left,right)=>right.root.length-left.root.length)[0]
        if(!cached)return false
        this.repositories=cached.repositories.filter(repository=>this.directoryContains(workspace.root,repository.root,workspace.kind))
        for(const repository of this.repositories)if(workspace.kind==='remote'&&this.selection?.remote)repository.workspace=remoteWorkspace(this.selection.remote,repository.root)
        this.gitGroups=this.repositories.flatMap(repository=>repository.groups)
        this.gitWorkspace=this.repositories[0]?.workspace
        this.gitScope=this.currentGitScope();this.gitScanCompleted=true;this.gitNeedsScan=false
        this.gitNotice=cached.notice;this.render()
        return true
    }
    private invalidateGitScanCache(workspace:Workspace):void {
        const context=this.gitCacheContext(workspace)
        for(const [key,entry] of this.gitScanCache)if(entry.context===context&&
            (this.directoryContains(entry.root,workspace.root,workspace.kind)||this.directoryContains(workspace.root,entry.root,workspace.kind)))this.gitScanCache.delete(key)
    }
    private ensureGitScan():void{
        if(!this.browserWorkspace||this.gitLoading||this.browserWorkspace.kind==='remote'&&!this.selection?.remote)return
        const scope=this.currentGitScope()
        if((this.gitNeedsScan||this.gitScope!==scope)&&!this.reuseGitScan()&&!this.automaticGitScans.has(scope)){
            this.automaticGitScans.add(scope)
            void this.gitStatus(true)
        }
    }
    gitStatus (background=false):Promise<void>{
        if(this.gitLoading){
            // A scan started on workspace entry may predate the user's changes.
            // Queue one fresh manual scan, sharing it across concurrent callers.
            if(!background&&this.backgroundScan&&this.gitScan){
                this.backgroundScan=false
                const version=this.gitVersion
                this.gitScan=this.gitScan.then(()=>{if(version===this.gitVersion)return this.gitStatus()})
            }
            return this.gitScan??Promise.resolve()
        }
        this.backgroundScan=background
        const scan=this.scanGit(background)
        this.gitScan=scan
        return scan
    }
    private async scanGit (background=false): Promise<void> {
        if(this.gitSetupBusy||this.gitLoading||this.repositories.some(repository=>repository.busy))return
        const selection=this.selection,key=this.browsingKey(selection),workspace=this.currentDirectoryWorkspace(),scope=this.currentGitScope(),version=this.version,request=++this.gitVersion
        if(!workspace||workspace.kind==='remote'&&!selection?.remote)return
        this.invalidateGitScanCache(workspace)
        this.gitAbort?.abort();const controller=new AbortController();this.gitAbort=controller
        const active=()=>version===this.version&&request===this.gitVersion&&!controller.signal.aborted&&scope===this.currentGitScope()&&this.browsingKey(this.selection)===key
        if(!this.gitScopeBelongsHere(this.gitScope)){this.repositories=[];this.gitGroups=[];this.gitScope=undefined;this.gitScanCompleted=false}
        const previous=this.gitScope===scope?new Map(this.repositories.map(repository=>[repository.root,repository])):new Map<string,GitRepositoryView>()
        if(this.gitScope!==scope){this.repositories=[];this.gitGroups=[]}
        this.gitScope=scope
        this.gitScanCompleted=false;this.gitLoading=true;this.error='';this.gitNotice='';this.render()
        const repositories:GitRepositoryView[]=[],jobs:Promise<void>[]=[]
        let running=0;const waiters:Array<()=>void>=[]
        const load=async(entry:GitRepositoryView)=>{
            if(running>=2)await new Promise<void>(resolve=>waiters.push(resolve));else running++
            try{
                if(!active())return
                const git=workspaceGit(entry.workspace,controller.signal,true)
                const changes=await git.status()
                if(changes.length>1000)throw new Error(t('Git 变更超过 1000 项，请进入具体项目后刷新。'))
                if(!active())return
                const notice=this.selection?.workspace ? this.gitNoticeByRoot.get(entry.root) : undefined
                if(notice){entry.error=notice.error;entry.message=notice.message}
                this.applyGitChanges(entry,changes);this.render()
                await this.loadGitInspector(entry,controller.signal,background)
            }catch(error){logOperation('读取 Git 仓库状态',{root:entry.root,background,error:String(error)});if(active()&&!background)entry.error=String(error)}
            finally{
                if(active()){entry.loading=false;this.gitGroups=repositories.flatMap(repository=>repository.groups);this.render()}
                const next=waiters.shift();if(next)next();else running--
            }
        }
        try {
            const discovery=await discoverGitRepositories(workspace,{maxDepth:2,maxDirectories:60,maxRepositories:10,maxDurationMs:3000,concurrency:2,scanNestedRepositories:false,signal:controller.signal,onRepository:root=>{
                if(!active())return
                const repository=workspace.kind==='remote' && selection?.remote ? remoteWorkspace(selection.remote,root) : terminalLocalWorkspace(root,this.source??undefined)
                const entry:GitRepositoryView=previous.get(root)??{workspace:repository,name:workspacePath(repository.kind).basename(root)||root,root,
                    expanded:this.collapsed.has(this.repositoryKey(root))?!this.collapsed.get(this.repositoryKey(root)):root===workspace.root,groups:[],error:'',count:0,loading:true,
                    branch:'',branches:[],commits:[],inspector:'',inspectorLoading:false,inspectorError:''}
                // A refresh may reuse the repository view while SSH has reconnected.
                // Keep its Git backend bound to the current session-backed workspace.
                entry.workspace=repository
                entry.loading=true
                repositories.push(entry);repositories.sort((a,b)=>a.root.localeCompare(b.root))
                this.repositories=[...repositories,...[...previous.values()].filter(entry=>!repositories.includes(entry))];this.gitWorkspace=repositories[0]?.workspace;this.render()
                jobs.push(load(entry))
            }})
            if(!active())return
            if(repositories.length===1&&!this.collapsed.has(this.repositoryKey(repositories[0].root)))repositories[0].expanded=true
            await Promise.all(jobs)
            if(!active())return
            this.gitNeedsScan=false
            this.repositories=[...repositories];this.gitGroups=repositories.flatMap(repository=>repository.groups);this.gitScope=scope;this.gitScanCompleted=true
            this.gitNotice=[discovery.truncated?t('已限制扫描范围：最多 2 层、60 个目录、10 个仓库、5000 个条目（单目录 2000）。可进入项目目录查看其余仓库。'):'',
                discovery.skipped.length?t`部分目录无法读取或探测（${discovery.skipped.length} 项）`:''].filter(Boolean).join(' ')
            this.gitScanCache.set(scope,{root:workspace.root,context:this.gitCacheContext(workspace),repositories:[...repositories],complete:!discovery.truncated&&!discovery.skipped.length,notice:this.gitNotice})
            while(this.gitScanCache.size>24)this.gitScanCache.delete(this.gitScanCache.keys().next().value!)
        }catch(error){logOperation('扫描 Git 仓库',{root:workspace.root,background,error:String(error)});controller.abort();if(version===this.version&&request===this.gitVersion){if(!background)this.error=String(error);this.gitLoading=false;this.render()}}
        finally{
            if(active()){
                this.gitLoading=false;this.gitAbort=undefined
                for(const repository of this.repositories){repository.loading=false;repository.inspectorPending=false}
            }
            this.render()
        }
    }
    async openChange (change: GitChange, staged: boolean, repository?:GitRepositoryView): Promise<void> {
        const workspace=repository?.workspace??this.gitWorkspace
        if(!workspace)return
        const tab=this.activeTab
        try {
            if(isGitConflict(change)){
                await openFilePane(this.app,{type:ArwEditorComponent,inputs:{workspace,filePath:change.path}},this.source,this.config?.store.omw?.fileLayout,this.tabs)
                return
            }
            const patch=change.index==='?'?addedFilePatch((await workspace.read(change.path)).content):await workspaceGit(workspace).diff(change,staged)
            if(tab!==this.activeTab)return
            await openFilePane(this.app,{type:ArwEditorComponent,inputs:{workspace,filePath:change.path,readonly:true,diffPatch:patch,diffStaged:staged}},this.source,this.config?.store.omw?.fileLayout,this.tabs)
        }catch(error){if(tab===this.activeTab){this.error=String(error);this.render()}}
    }
    async toggleForwarding (): Promise<void> {
        const selection=this.selection
        if(!this.canForward||!selection?.workspace)return
        await this.forwarding.toggle(this.source as any,selection.workspace.root,()=>this.selection?.workspace===selection.workspace)
        this.render()
    }
    copyCli (): void {if(this.canForward)this.forwarding.copy(this.source as any,this.selection!.workspace!.root)}
    gitSyncLabel(repository:GitRepositoryView):string{
        if(repository.inspectorPending)return t('正在读取同步状态…')
        return repository.syncState?syncStateLabel(repository.syncState):repository.syncError?t('同步状态读取失败'):t('尚未读取同步状态')
    }
    commitSyncLabel(commit:GitCommit):string{
        return {unpushed:t('待推送'),synced:t('已在上游'),incoming:t('待拉取'),pushed:t('已推送'),pulled:t('已拉取'),unknown:t('同步状态未知')}[commit.syncStatus??'unknown']
    }
    private async recordGitSync(repository:GitRepositoryView,direction:'pull'|'push',operation:()=>Promise<boolean|void>):Promise<void>{
        const git=this.git(repository)
        const before=(await git.probe(['rev-parse','--verify','--quiet','HEAD']))?.trim()
        const state=await readGitSyncState(git).catch(()=>undefined)
        const outgoing=state?.kind==='tracked'&&state.head&&state.upstreamOid
            ? (await git.run(['rev-list',state.head,'--not',state.upstreamOid,'--']).catch(()=>'')).trim().split('\n').filter(Boolean):[]
        if(await operation()===false)throw new Error(t('Git 中继未完成，请查看通知中的错误详情。'))
        if(direction==='push'){
            if((await git.probe(['rev-parse','--verify','--quiet','HEAD']))?.trim()!==before)return
            repository.pushedCommits??=new Set()
            for(const hash of outgoing)repository.pushedCommits.add(hash)
        }else if(before){
            const added=(await git.run(['rev-list','HEAD','--not',before,'--']).catch(()=>{
                repository.syncError=t('拉取已完成，但无法读取本次提交范围；请刷新提交记录。')
                return ''
            })).trim().split('\n').filter(Boolean)
            repository.pulledCommits??=new Set()
            for(const hash of added)repository.pulledCommits.add(hash)
        }
    }
    canSyncGit(repository:GitRepositoryView):boolean{
        return repository.workspace.kind==='local'||Boolean(this.canForward&&this.selection?.remote?.open)
    }
    async syncGit(action:LocalGitSyncAction,repository:GitRepositoryView,quiet=false):Promise<void>{
        if(!this.canSyncGit(repository)||!this.repositories.includes(repository)||repository.busy||repository.loading||this.gitLoading)return
        if(repository.workspace.kind==='local')await this.localSync(action,repository,quiet)
        else await this.relay(action,repository,quiet)
    }
    async localSync(action:LocalGitSyncAction,repository:GitRepositoryView,quiet=false):Promise<void>{
        if(repository.workspace.kind!=='local'||!this.repositories.includes(repository)||repository.loading||this.gitLoading)return
        const labels={fetch:t('已提取上游状态'),pull:t('已快进拉取'),push:t('已推送到上游分支')}
        await this.gitOperation(repository,async()=>{
            const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),600_000)
            if(!quiet)repository.relayProgress={fetch:t('正在提取上游状态…'),pull:t('正在拉取上游更新…'),push:t('正在推送到上游…')}[action]
            repository.relayCancel=()=>controller.abort();this.render()
            try{
                const operation=()=>syncLocalGit(repository.workspace.root,action,controller.signal,repository.workspace.executionEnvironment==='wsl'?async(args,signal)=>{
                    const result=await repository.workspace.runGit!(args,signal)
                    if(result.exitCode!==0||result.truncated)throw new Error(result.stderr.trim()||`Git failed (${result.exitCode})`)
                    return result.stdout
                }:undefined)
                if(action==='fetch')await operation()
                else await this.recordGitSync(repository,action,operation)
            }
            catch(error){throw new Error(redactSensitiveText(String(error instanceof Error?error.message:error)))}
            finally{clearTimeout(timeout);repository.relayProgress=undefined;repository.relayCancel=undefined;await this.loadGitInspector(repository,undefined,quiet)}
        },labels[action],quiet)
    }
    async relay (direction:'fetch'|'pull'|'push',repository?:GitRepositoryView,quiet=false):Promise<void>{
        if(!this.canForward||!this.selection?.workspace)return
        const entry=repository??this.repositories.find(entry=>entry.root===this.breadcrumb)
        if(!entry||entry.workspace.kind!=='remote'||entry.loading||this.gitLoading)return
        const source=this.source as any
        await this.gitOperation(entry,async()=>{
            const w=entry.workspace
            if(!quiet)entry.relayProgress=t('正在检查仓库与上游配置…');this.render()
            try{
                const operation=()=>{
                    entry.relayCancel=()=>this.tasks.cancel(source)
                    return this.tasks.run(source,{id:w.id,root:w.root,host:w.host},direction,{
                        throwOnError:true,quiet,
                        report:message=>{if(!quiet){entry.relayProgress=redactSensitiveText(message);this.render()}},
                    })
                }
                if(direction==='fetch'){
                    if(!await operation())throw new Error(t('Git 中继未完成，请查看通知中的错误详情。'))
                }else await this.recordGitSync(entry,direction,operation)
            }finally{entry.relayProgress=undefined;entry.relayCancel=undefined;this.render()}
        },direction==='fetch'?t('已提取上游状态'):direction==='push'?t('已推送到上游分支'):t('已快进拉取'),quiet)
        if(this.repositories.includes(entry)&&!entry.error)await this.loadGitInspector(entry,undefined,quiet)
    }
    cancelRelay(repository:GitRepositoryView):void{repository.relayCancel?.()}
    get isRemote():boolean{return this.selection?.workspace?.executionEnvironment==='wsl'||Boolean(this.source&&isWslTerminal(this.source))||this.selection?.workspace?.kind==='remote'||Boolean(this.selection?.remote)||Boolean(this.source&&isSshTab(this.source))}
    get workspaceLabel():string{
        if(this.selection?.workspace)return this.selection.workspace.label
        const remote=this.selection?.remote
        return remote?`${remote.authUsername??remote.profile.options.user??''}@${remote.profile.options.host}`:t('未选择目录')
    }
    get connectionLabel():string{
        if(this.selection?.workspace?.executionEnvironment==='wsl'||(this.source&&isWslTerminal(this.source)))return t('WSL 远程工作区')
        if(this.selection?.workspace)return this.isRemote?t('SSH 远程工作区'):t('本地工作区')
        if(this.selection?.hint&&this.isRemote)return this.selection.hint
        return this.selection?.remote?.open?t('SSH 已连接 · 正在读取工作路径'):this.selection?t('正在读取工作路径'):t('等待终端')
    }
    private watchController?:AbortController
    private snapshotController?:AbortController
    private watchTab?:object
    private watchedWorkspace?:Workspace
    private watchNotice=''
    private snapshotNotice=''
    private snapshotInputs:string[]=[]
    private gitChangedByWatch=false
    private gitWatchLastRefresh=0
    private workspaceChangeTimer?:ReturnType<typeof setTimeout>
    private workspaceChangePending=false
    private workspaceChangeBusy=false
    private sameWorkspace(a?:Workspace,b?:Workspace):boolean{
        return Boolean(a&&b&&a.kind===b.kind&&a.root===b.root&&a.host===b.host)
    }
    private watchWorkspace():void{
        const workspace=this.browserWorkspace??this.selection?.workspace,tab=this.activeTab
        if((this.watchController||this.snapshotController)&&this.watchTab===tab&&this.sameWorkspace(this.watchedWorkspace,workspace))return
        this.watchController?.abort();this.watchController=undefined;this.snapshotController?.abort();this.snapshotController=undefined
        this.watchedWorkspace=undefined;this.watchTab=tab;this.watchNotice='';this.snapshotNotice='';this.snapshotInputs=[]
        if(!workspace)return
        this.watchedWorkspace=workspace
        if(workspace.watch){
            const controller=new AbortController();this.watchController=controller
            void workspace.watch(()=>{this.gitChangedByWatch=true;this.workspaceChanged(workspace)},error=>this.watchFailed(workspace,error),controller.signal,()=>[...this.snapshotDirectories(),...(this.mode==='git'?this.repositories.map(repository=>workspace.kind==='local'?resolve(repository.root,'.git'):posix.join(repository.root,'.git')):[])])
                .catch(error=>{if(!controller.signal.aborted)this.watchFailed(workspace,error)})
        }else if(workspace.watchSnapshot){
            this.startSnapshotWatch(workspace)
        }
    }
    private watchFailed(workspace:Workspace,error:unknown):void{
        if(this.watchController?.signal.aborted||workspace!==this.watchedWorkspace||workspace!==(this.browserWorkspace??this.selection?.workspace))return
        logOperation('监视工作区目录',{root:workspace.root,error:String(error)})
        this.watchController?.abort();this.watchController=undefined
        this.render()
    }
    private startSnapshotWatch(workspace:Workspace):void{
        if(!workspace.watchSnapshot)return
        const controller=new AbortController();this.snapshotController=controller
        void workspace.watchSnapshot(()=>this.snapshotDirectories(),inputs=>{
            this.snapshotInputs=inputs??[]
            this.gitChangedByWatch=true
            this.workspaceChanged(workspace)
        },controller.signal)
            .catch(error=>logOperation('监视远程目录快照',{root:workspace.root,error:String(error)}))
    }
    private snapshotDirectories():string[]{
        const directories=[this.relativePath||'.']
        for(const node of this.nodes)if(node.directory&&node.expanded)directories.push(node.path)
        if(this.mode==='git')for(const repository of this.repositories)if(repository.expanded)directories.push(repository.root)
        return [...new Set(directories)].slice(0,32)
    }
    private workspaceChanged(workspace:Workspace):void{
        if(!this.sameWorkspace(workspace,this.browserWorkspace??this.selection?.workspace))return
        this.workspaceChangePending=true
        if(this.workspaceChangeTimer)clearTimeout(this.workspaceChangeTimer)
        const delay=this.mode==='git'?Math.max(80,5000-(Date.now()-this.gitWatchLastRefresh)):80
        this.workspaceChangeTimer=setTimeout(()=>{this.workspaceChangeTimer=undefined;void this.flushWorkspaceChanges()},delay)
    }
    private async flushWorkspaceChanges():Promise<void>{
        if(this.workspaceChangeBusy||!this.workspaceChangePending||this.uploadBusy)return
        this.workspaceChangeBusy=true;this.workspaceChangePending=false
        const version=this.version,tab=this.activeTab
        const workspace=this.browserWorkspace??this.selection?.workspace
        this.snapshotInputs=[]
        try{
            if(this.mode==='files')await this.refreshFiles({preserveError:true,background:true})
            else if(this.mode==='git'&&!this.gitLoading&&this.gitChangedByWatch)await this.refreshWatchedGit()
        }finally{
            if(workspace&&version===this.version&&tab===this.activeTab)await refreshOpenedWorkspaceFiles(this.app,workspace)
            this.workspaceChangeBusy=false
            if(version===this.version&&tab===this.activeTab&&this.workspaceChangePending)this.workspaceChanged(this.browserWorkspace??this.selection!.workspace!)
        }
    }
    get watchUnavailable():string{return this.watchNotice}
    get snapshotUnavailable():string{return this.snapshotNotice}
    private async refreshWatchedGit():Promise<void>{
        if(!this.repositories.length){this.gitChangedByWatch=false;return}
        const version=this.version,tab=this.activeTab,scope=this.gitScope
        const active=()=>version===this.version&&tab===this.activeTab&&scope===this.gitScope&&!this.gitLoading
        if(Date.now()-this.gitWatchLastRefresh<5000){this.workspaceChangePending=true;return}
        this.gitWatchLastRefresh=Date.now()
        this.gitChangedByWatch=false
        for(const repository of this.repositories){
            if(!active())return
            try{
                if(repository.busy||repository.loading)continue
                const content=await readBackgroundGit(repository.workspace,['status','--porcelain=v1','-z','--untracked-files=all'])
                if(content.truncated)throw new Error(t('Git 变更过多，已停止自动更新，请进入具体项目后刷新。'))
                if(!active())return
                if(content.exitCode===0&&content.stdout!==repository.watchedStatus){
                    const changes=parseGitStatus(content.stdout)
                    if(changes.length>1000)throw new Error(t('Git 变更超过 1000 项，请进入具体项目后刷新。'))
                    if(!active())return
                    repository.watchedStatus=content.stdout
                    this.applyGitChanges(repository,changes)
                }
            }catch(error){logOperation('自动刷新 Git 状态',{root:repository.root,error:String(error)})}
        }
        if(active())this.render()
    }
    ngAfterViewInit():void{this.viewReady=true;this.restoreFileScroll();this.watchWorkspace()}
    private disposeWorkspaceWatch():void{clearTimeout(this.workspaceChangeTimer);this.watchController?.abort();this.snapshotController?.abort();this.snapshotController=undefined;this.watchController=undefined;this.watchedWorkspace=undefined;this.snapshotInputs=[]}
    ngOnDestroy():void{clearTimeout(this.completionTimer);this.uploadDialog=undefined;this.treeAbort?.abort();this.disposeWorkspaceWatch();this.cancelUpload();this.gitSetupController?.abort();this.viewReady=false;this.unsubscribeActivity();clearTimeout(this.activityRender);this.gitAbort?.abort();this.subscription.unsubscribe();this.stopForwarding()}
}

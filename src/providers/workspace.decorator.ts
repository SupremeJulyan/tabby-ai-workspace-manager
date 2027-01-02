import { WorkspaceSshConnections } from '../adapters/workspace-ssh'
import { isSshTab } from '../adapters/ssh-compat'
import { registerRemoteFileLimit } from '../arw-tree/remote-file-limit'
import { prepareWorkspaceRecovery } from '../shared/workspace-recovery'
import { logOperation } from '../services/operation-log'
import { registerPaneProportions } from '../shared/pane-proportions'
import { setTerminalCommandMode } from '../shared/terminal-command'
import { t } from '../shared/i18n'
import { Injectable } from '@angular/core'
import { TerminalDecorator, BaseTerminalTabComponent } from 'tabby-terminal'
import { AppService, ConfigService, PlatformService, NotificationsService, TabRecoveryService } from 'tabby-core'
import { dirname, join } from 'node:path'
import { AutomaticAiTiling } from '../arw-ai-cli/tiling'
import { addAiCloseButton } from '../arw-ai-cli/close-button'
import { prepareAiRecovery } from '../arw-ai-cli/recovery'
import { WorkspaceRegistry } from '../services/workspace-registry.service'
import { ProjectStore } from '../arw-tree/project.store'

interface RestoredAiForwarding {id:string;release:()=>void}

@Injectable()
export class WorkspaceTerminalDecorator extends TerminalDecorator {
    private unregisterRemoteFileLimit?:()=>void
    private unregisterPaneProportions?:()=>void
    private automaticTiling?:AutomaticAiTiling
    private closeButtons=new Map<BaseTerminalTabComponent<any>,()=>void>()
    private aiForwarding=new WeakMap<BaseTerminalTabComponent<any>,RestoredAiForwarding>()
    private aiForwardingAttached=new WeakSet<BaseTerminalTabComponent<any>>()
    private sshConnections?:WorkspaceSshConnections
    private selectionSubscription:{unsubscribe():void}
    constructor (private registry: WorkspaceRegistry, private platform?:PlatformService, private notifications?:NotificationsService, private app?:AppService, private config?:ConfigService, private recovery?:TabRecoveryService, private projects?:ProjectStore) {
        super()
        if(app)this.sshConnections=new WorkspaceSshConnections(app)
        this.selectionSubscription=registry.selectionChanged.subscribe(({terminal,selection})=>this.restoreAiForwarding(terminal,selection))
        if(app)this.unregisterRemoteFileLimit=registerRemoteFileLimit(app,()=>this.config?.store.omw?.remoteFileLimit)
        if(app)this.unregisterPaneProportions=registerPaneProportions(app,()=>this.config?.store.omw?.paneProportions)
        if(app?.tabsChanged$)this.automaticTiling=new AutomaticAiTiling(app,error=>logOperation('AI 终端自动平铺',{error:String(error)}))
    }
    ngOnDestroy():void {this.sshConnections?.dispose();this.selectionSubscription.unsubscribe();this.automaticTiling?.dispose();this.unregisterPaneProportions?.();this.unregisterRemoteFileLimit?.()}
    private releaseAiForwarding(terminal:BaseTerminalTabComponent<any>):void {
        this.aiForwarding.get(terminal)?.release()
        this.aiForwarding.delete(terminal)
    }
    private restoreAiForwarding(terminal:BaseTerminalTabComponent<any>,selection:import('../services/workspace-registry.service').WorkspaceSelection):void {
        const env=terminal.profile?.options?.env
        if(!env?.ARW_WORKSPACE_ROOT||env.ARW_WORKSPACE_KIND!=='remote'||!selection.workspace||!selection.remote?.open||!this.projects)return
        const project=this.projects.findRemoteProject(selection.workspace,selection.remote)
        const target=project??{id:selection.workspace.id,root:selection.workspace.root,name:selection.workspace.titleName??selection.workspace.name}
        let held=this.aiForwarding.get(terminal)
        if(held?.id!==target.id){held?.release();held=undefined}
        if(!held){
            held={id:target.id,release:this.projects.retainForAi(target.id)}
            this.aiForwarding.set(terminal,held)
            if(!this.aiForwardingAttached.has(terminal)){
                this.aiForwardingAttached.add(terminal)
                terminal.destroyed$?.subscribe(()=>this.releaseAiForwarding(terminal))
            }
        }
        const workspace={...selection.workspace,sourceWorkspace:selection.workspace,id:target.id}
        const source=selection.sourceTerminal??selection.terminal
        void (project?this.projects.open(project,workspace,selection.remote,source)
            :this.projects.openTransient(target,workspace,selection.remote,source))
            .catch(error=>logOperation('恢复 AI 工作区转发',{root:workspace.root,error:String(error)}))
    }
    attach (terminal: BaseTerminalTabComponent<any>): void {
        try {
            const configPath=this.platform?.getConfigPath?.()
            const agent=this.config?.store.omw?.agent
            if(configPath)prepareAiRecovery(terminal,join(dirname(configPath),'awm'),join(__dirname,'arw.cjs'),agent?.command?.trim()===terminal.profile?.options?.command?agent?.resumeArgs:undefined)
        } catch(error){this.notifications?.error(t('AI 对话恢复准备失败'),String(error))}
        const session=this.registry.aiSessions?.attach(terminal)
        if(session)this.registry.collaboration?.attach(session)
        if(this.app&&!this.closeButtons.has(terminal)){
            const remove=addAiCloseButton(terminal,this.app,error=>this.notifications?.error(t('关闭 AI 终端失败'),String(error)),session?.id)
            if(remove)this.closeButtons.set(terminal,remove)
        }
        prepareWorkspaceRecovery(terminal,()=>{
            if(this.recovery&&this.app)void this.recovery.saveTabs(this.app.tabs).catch(error=>logOperation('保存工作区恢复快照',{error:String(error)}))
        })
        if(isSshTab(terminal))this.sshConnections?.attach(terminal)
        this.registry.register(terminal)
    }
    detach (terminal: BaseTerminalTabComponent<any>): void { if(isSshTab(terminal))this.sshConnections?.detach(terminal);this.releaseAiForwarding(terminal);setTerminalCommandMode(terminal,false);this.closeButtons.get(terminal)?.();this.closeButtons.delete(terminal);this.registry.unregister(terminal); super.detach(terminal) }
}

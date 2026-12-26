import { scheduleSnapshotCleanup } from './services/snapshot-retention'
import { WorkspaceRecoveryProvider } from './providers/workspace-recovery.provider'
import { logOperation } from './services/operation-log'
import { setArwLocale } from './shared/i18n'
import { ArwTranslatePipe } from './shared/translate.pipe'
import { t } from './shared/i18n'
import { NgModule, NgZone } from '@angular/core'
import { CommonModule } from '@angular/common'
import { FormsModule } from '@angular/forms'
import { SettingsTabProvider } from 'tabby-settings'
import { ArwSettingsComponent, ArwSettingsTabProvider } from './arw-ai-cli/settings.component'
import { NotificationsService, TabContextMenuItemProvider, ConfigProvider, ToolbarButtonProvider, ConfigService, PlatformService, LocaleService } from 'tabby-core'
import { dirname, join } from 'node:path'
import { TerminalDecorator } from 'tabby-terminal'
import { ForwardingService } from './arw-cli/forwarding.service'
import { WorkspaceTerminalDecorator } from './providers/workspace.decorator'
import { WorkspaceRegistry } from './services/workspace-registry.service'
import { ArwTreeComponent } from './arw-tree/tree.component'
import { ArwRemoteHostsComponent } from './arw-tree/remote-hosts.component'
import { ArwPreviewComponent } from './arw-tree/preview.component'
import { ArwEditorComponent } from './arw-tree/editor.component'
import { SidebarService } from './arw-tree/sidebar.service'
import { AiLauncherService } from './arw-ai-cli/launcher.service'
import { ArwConfigProvider } from './config'
import { WorkspaceToolbarProvider } from './providers/workspace-toolbar.provider'
import { requireSshCompatibility } from './adapters/ssh-compat'
import { ArwContextMenuProvider } from './providers/context-menu.provider'
import { WorkspacesService } from './services/workspaces.service'
import { GitTasksService } from './services/git-tasks.service'
import { installUserCli, attachCliUninstall } from './arw-ai-cli/cli-lifecycle'
import { nativeTransfers } from './adapters/native-transfer'
import { ProjectStore } from './arw-tree/project.store'
import { TabRecoveryProvider } from 'tabby-core'
import { FileRecoveryProvider } from './providers/file-recovery.provider'

@NgModule({
    imports:[CommonModule,FormsModule],
    declarations:[ArwTreeComponent,ArwEditorComponent,ArwSettingsComponent,ArwPreviewComponent,ArwTranslatePipe,ArwRemoteHostsComponent],
    providers: [
        WorkspacesService,
        GitTasksService,
        { provide: TabContextMenuItemProvider, useClass: ArwContextMenuProvider, multi: true },
        ForwardingService,
        { provide: TerminalDecorator, useClass: WorkspaceTerminalDecorator, multi: true },
        WorkspaceRegistry, SidebarService, AiLauncherService,
        { provide: ProjectStore, useFactory: (config:ConfigService, platform?:PlatformService, notifications?:NotificationsService) => {
            const configPath=platform?.getConfigPath()
            const store=new ProjectStore(config,configPath?join(dirname(configPath), 'omw', 'workspaces.json'):undefined,nativeTransfers(platform))
            void (platform?store.restoreLocal():store.syncCatalog()).catch(error=>logOperation('自动恢复工作区转发',{error:String(error)}))
            return store
        }, deps: [ConfigService,PlatformService,NotificationsService] },
        { provide:ConfigProvider,useClass:ArwConfigProvider,multi:true },
        { provide:ToolbarButtonProvider,useClass:WorkspaceToolbarProvider,multi:true },
        { provide:SettingsTabProvider,useClass:ArwSettingsTabProvider,multi:true },
        { provide:TabRecoveryProvider,useClass:FileRecoveryProvider,multi:true },
        { provide:TabRecoveryProvider,useClass:WorkspaceRecoveryProvider,multi:true },
    ],
})
export default class ArwModule {
    private stopCleanup?:()=>void
    private detachCliUninstall?:()=>void
    private localeSubscription?:{unsubscribe():void}
    ngOnDestroy():void {this.stopCleanup?.();this.localeSubscription?.unsubscribe();this.detachCliUninstall?.()}
    constructor (notifications: NotificationsService, sidebar:SidebarService, locale:LocaleService, platform?:PlatformService, zone?:NgZone) {
        // Tabby waits for Angular stability before attaching terminal frontends.
        this.stopCleanup=zone?.runOutsideAngular(()=>scheduleSnapshotCleanup())
        const cliSource=join(__dirname,'arw.cjs')
        if(platform)this.detachCliUninstall=attachCliUninstall(platform,cliSource)
        const configPath=platform?.getConfigPath?.()
        void installUserCli(cliSource,undefined,undefined,{configDirectory:configPath?dirname(configPath):undefined}).catch(error=>notifications.error('ARW CLI',String(error)))
        setArwLocale(locale.getLocale())
        this.localeSubscription=locale.localeChanged$.subscribe(value=>setArwLocale(value))
        sidebar.install()
        try { requireSshCompatibility() } catch (error) {
            notifications.error(t('ARW SSH 接口不兼容'), error instanceof Error ? error.message : String(error))
        }
    }
}

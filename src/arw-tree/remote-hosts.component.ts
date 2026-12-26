import { ChangeDetectorRef, Component, OnDestroy, OnInit } from '@angular/core'
import { isSshTab } from '../adapters/ssh-compat'
import { isAiPane } from '../shared/pane-kind'
import { wslLoginUser } from '../shared/wsl-directory'
import { Subscription } from 'rxjs'
import { AppService, ConfigService, NotificationsService, PlatformService, SplitTabComponent } from 'tabby-core'
import type { SSHProfile } from 'tabby-ssh'
import { matchesLocal, loginKey, RemoteHost, RemoteLogin, TabbySshProfiles } from '../adapters/ssh-profiles'
import { WorkspaceRegistry } from '../services/workspace-registry.service'
import { t } from '../shared/i18n'
import { redactSensitiveText } from '../shared/redact'
import { ProjectStore } from './project.store'
import { REMOTE_HOSTS_STYLES, REMOTE_HOSTS_TEMPLATE } from './remote-hosts.view'

function readPreference (key: string): unknown {
    try { return JSON.parse(localStorage.getItem('arw.hosts.' + key) ?? 'null') } catch { return null }
}

function savePreference (key: string, value: unknown): void {
    try { localStorage.setItem('arw.hosts.' + key, JSON.stringify(value)) } catch { /* Session-only preferences */ }
}

@Component({
    selector: 'arw-remote-hosts',
    template: REMOTE_HOSTS_TEMPLATE,
    styles: [REMOTE_HOSTS_STYLES],
    providers: [TabbySshProfiles],
})
export class ArwRemoteHostsComponent implements OnInit, OnDestroy {
    hosts: RemoteHost[] = []
    expanded = readPreference('expanded') !== false
    showStatus = readPreference('showStatus') !== false
    loading = false
    busy = false
    error = ''
    readonly expandedHosts = new Set<string>()
    readonly status = new Map<string, string>()
    activeKey?: string
    private wslSource?: object
    shellId = ''

    selectShell (login: RemoteLogin, id: string): void {
        this.shellId = id
        savePreference('shell.' + login.key, id)
    }
    private revision = 0
    private subscriptions = new Subscription()

    constructor (private ssh: TabbySshProfiles, private config: ConfigService, private registry: WorkspaceRegistry,
        private projects: ProjectStore, private app: AppService, private platform: PlatformService,
        private notifications: NotificationsService, private change: ChangeDetectorRef) {}

    ngOnInit (): void {
        this.subscriptions.add(this.config.changed$.subscribe(() => void this.refresh()))
        this.subscriptions.add(this.registry.current.subscribe(() => this.updateStatus()))
        this.subscriptions.add(this.registry.sshSessionsChanged.subscribe(() => this.updateStatus()))
        this.subscriptions.add(this.projects.changed.subscribe(() => this.updateStatus()))
        void this.refresh()
    }

    ngOnDestroy (): void {
        this.revision++
        this.subscriptions.unsubscribe()
    }

    private updateStatus (): void {
        this.status.clear()
        const selection = this.registry.current.value
        const active = selection?.sourceTerminal ?? selection?.terminal
        this.activeKey = undefined
        if (selection?.workspace?.kind === 'local') {
            const local = this.hosts.find(host => host.local && (!active || matchesLocal(host.logins[0], active as any)))
            if (local?.logins[0]) {
                const login=local.logins[0]
                if (login.distribution && active && active !== this.wslSource) {
                    this.wslSource=active
                    void wslLoginUser(active as any).then(user=>{
                        if (user && this.wslSource===active && !this.subscriptions.closed) {
                            login.user=user
                            this.scheduleRender()
                        }
                    })
                }
                this.activeKey = local.logins[0].key
                this.status.set(local.logins[0].key, '已连接')
            }
        }
        for (const tab of this.registry.connectedSshTabs) {
            const key = loginKey(tab.profile)
            if (tab === active) this.activeKey = key
            const phase = this.projects.sessionPhase(tab.sshSession!)
            if (phase === 'error') this.status.set(key, '转发错误')
            else if (phase === 'forwarding' && this.status.get(key) !== '转发错误') this.status.set(key, 'Agent 转发中')
            else if (!this.status.has(key)) this.status.set(key, phase === 'starting' ? '正在建立转发' : '已连接')
        }
        this.scheduleRender()
    }

    private renderPending = false
    private scheduleRender (): void {
        // Tabby can finish native async calls outside Angular's zone.
        if (this.renderPending) return
        this.renderPending = true
        void Promise.resolve().then(() => {
            this.renderPending = false
            if (!this.subscriptions.closed) this.change.detectChanges()
        })
    }

    async refresh (): Promise<void> {
        const revision = ++this.revision
        this.loading = true
        this.error = ''
        this.scheduleRender()
        try {
            const hosts = await this.ssh.hosts()
            if (revision !== this.revision) return
            const local = hosts.find(host => host.local)
            const account = local?.logins[0]
            const saved = account && readPreference('shell.' + account.key)
            this.shellId = account?.shells?.find(shell => shell.id === saved)?.id ?? ''
            if (local) this.expandedHosts.add(local.host)
            this.hosts = hosts
            this.wslSource=undefined
            for (const host of hosts) {
                const login=host.logins[0]
                login?.defaultUser?.then(user=>{
                    if (revision===this.revision && !login.user) {
                        login.user=user
                        this.scheduleRender()
                    }
                })
            }
            this.updateStatus()
        } catch (error) {
            if (revision === this.revision) this.error = redactSensitiveText(String(error))
        } finally {
            if (revision === this.revision) {
                this.loading = false
                this.scheduleRender()
            }
        }
    }

    togglePanel (): void {
        this.expanded = !this.expanded
        savePreference('expanded', this.expanded)
        this.scheduleRender()
    }

    toggle (items: Set<string>, key: string): void {
        if (items.has(key)) items.delete(key)
        else items.add(key)
        this.scheduleRender()
    }

    trackHost (_: number, host: RemoteHost): string { return host.host }
    trackLogin (_: number, login: RemoteLogin): string { return login.key }
    editable (host: RemoteHost): boolean { return host.logins.some(login => !login.readOnly) }
    active (host: RemoteHost): boolean { return host.logins.some(login => login.key === this.activeKey) }
    connected (host: RemoteHost): boolean { return host.logins.some(login => this.status.has(login.key)) }
    description (login: RemoteLogin): string {
        if (login.distribution) return login.user ? login.user + '@' + login.distribution : login.name
        return [login.name, (login.user ? login.user + '@' : '') + login.host + ':' + login.port,
            login.readOnly ? t('导入的 SSH 配置为只读') : ''].filter(Boolean).join('\n')
    }

    menu (event: MouseEvent): void {
        event.preventDefault()
        this.platform.popupContextMenu([
            { label: t('打开配置'), click: () => this.openSettings() },
            { type: 'checkbox', label: t('显示状态'), checked: this.showStatus, click: () => {
                this.showStatus = !this.showStatus
                savePreference('showStatus', this.showStatus)
                this.scheduleRender()
            } },
        ], event)
    }

    openSettings (): void { this.ssh.openSettings() }

    private async perform (operation: () => Promise<void>): Promise<void> {
        if (this.busy) return
        this.busy = true
        this.scheduleRender()
        try { await operation() }
        catch (error) { this.notifications.error(t('主机列表'), redactSensitiveText(String(error))) }
        finally {
            this.busy = false
            this.scheduleRender()
        }
    }

    add (host?: RemoteHost): Promise<void> {
        return this.perform(() => this.ssh.add(host))
    }

    loginMenu (event: MouseEvent, login: RemoteLogin): void {
        event.preventDefault()
        this.platform.popupContextMenu([
            { label: t('编辑登录配置'), click: () => void this.manage(login, 'editProfile') },
        ], event)
    }

    manage (login: RemoteLogin, action: 'editProfile'|'deleteProfile'): Promise<void> {
        return this.perform(() => this.ssh.manage(login, action))
    }

    removeHost (host: RemoteHost): Promise<void> {
        return this.perform(() => this.ssh.removeHost(host))
    }

    connect (login: RemoteLogin, directory?: string): Promise<void> {
        return this.perform(async () => {
            if (login.local) {
                const shellId = login.distribution ? undefined : this.shellId
                const active = this.app.activeTab
                const tabs = this.app.tabs ?? []
                const ordered = active ? [active, ...tabs.filter(tab => tab !== active)] : tabs
                for (const top of ordered) {
                    const split = top as SplitTabComponent
                    const panes = split.getAllTabs?.() ?? [top]
                    const target = panes.find(tab => !isAiPane(tab) && !isSshTab(tab) && matchesLocal(login, tab as any)
                        && (!shellId || (tab as any).profile?.id === shellId))
                    if (!target) continue
                    this.app.selectTab(top)
                    if (target !== top) {
                        this.registry.selectWorkspaceTerminal(split,target as any)
                        split.focus(target)
                    }
                    return
                }
                await this.ssh.connectLocal(login, shellId)
                return
            }
            const active = this.app.activeTab
            const tabs = this.app.tabs ?? []
            const ordered = active ? [active, ...tabs.filter(tab => tab !== active)] : tabs
            for (const top of ordered) {
                const split = top as SplitTabComponent
                const panes = split.getAllTabs?.() ?? [top]
                const focused = split.getFocusedTab?.()
                const matches = panes.filter(isSshTab).filter(tab => {
                    if (isAiPane(tab) || !tab.profile || loginKey(tab.profile) !== login.key) return false
                    const selection = this.registry.get(tab)
                    const options = tab.profile.options as SSHProfile['options'] & { arwWorkspace?: { root?: string } }
                    const root = selection?.workspace?.root ?? options?.arwWorkspace?.root
                    return !directory || root === directory
                })
                const target = matches.find(tab => tab === focused) ?? matches[0]
                if (!target) continue
                this.app.selectTab(top)
                if (target !== top) {
                    this.registry.selectWorkspaceTerminal(split, target)
                    split.focus(target)
                }
                return
            }
            await this.ssh.connect(login, directory)
        })
    }

}

import { ComponentFactoryResolver, Injectable, Injector } from '@angular/core'
import { AppService, ConfigService, PlatformService, ProfilesService, type PartialProfile, type Profile } from 'tabby-core'
import { SettingsTabComponent, SettingsTabProvider } from 'tabby-settings'
import type { ProfilesSettingsTabComponent } from 'tabby-settings/typings/components/profilesSettingsTab.component'
import type { SSHProfile } from 'tabby-ssh'
import { t } from '../shared/i18n'
import { restoredWorkspaceProfile } from '../shared/workspace-recovery'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { distributionArguments, isWslTerminal, wslLoginUser } from '../shared/wsl-directory'
import { userInfo } from 'node:os'

export interface RemoteLogin {
    id: string
    name: string
    host: string
    port: number
    user: string
    readOnly: boolean
    key: string
    distribution?: string
    defaultUser?: Promise<string>
    shells?: { id: string; name: string }[]
    local?: boolean
}

export interface RemoteHost {
    host: string
    logins: RemoteLogin[]
    local?: boolean
}

export function matchesLocal(login: RemoteLogin, terminal: {profile?: any}): boolean {
    if (!login.local || terminal.profile?.type !== 'local') return false
    if (!login.distribution) return !isWslTerminal(terminal)
    return isWslTerminal(terminal) && distributionArguments(terminal)[1]?.toLowerCase() === login.distribution.toLowerCase()
}

export function localLoginKey (user: string): string {
    return JSON.stringify(['local', user])
}

export function loginKey (profile: PartialProfile<SSHProfile>): string {
    const options = profile.options
    return JSON.stringify([profile.id, options?.host, options?.port ?? 22, options?.user ?? ''])
}

/** Keep the sidebar model limited to display fields. Tabby owns the full profiles and credentials. */
@Injectable()
export class TabbySshProfiles {
    private templateProfile?: PartialProfile<SSHProfile>
    private profilesLoaded = false

    constructor (private profiles: ProfilesService, private config: ConfigService,
        private app: AppService, private platform: PlatformService, private injector: Injector) {}

    private isLocalShell (profile: PartialProfile<Profile>): boolean {
        return profile.type === 'local' && !!profile.id && !profile.isTemplate &&
            !this.config.store.profileBlacklist?.includes(profile.id) && !isWslTerminal({profile})
    }

    private async list (local?: RemoteLogin): Promise<PartialProfile<SSHProfile>[]> {
        const profiles = await this.profiles.getProfiles({ includeBuiltin: true, clone: true })
        if (local) local.shells = profiles.filter(p => this.isLocalShell(p))
            .map(p => ({ id: p.id!, name: p.name || p.id! }))
        const sshProfiles=profiles.filter(p => p.type === 'ssh' && (p.isTemplate || !this.config.store.profileBlacklist?.includes(p.id)))
        this.templateProfile=sshProfiles.find(profile=>profile.isTemplate)
        this.profilesLoaded=true
        return sshProfiles
    }

    private async distributions (running=false): Promise<string[]> {
        if (process.platform !== 'win32') return []
        try {
            const { stdout } = await promisify(execFile)('wsl.exe', ['--list', ...(running ? ['--running'] : []), '--quiet'], {
                encoding: 'utf16le', windowsHide: true, timeout: 5000,
            })
            return stdout.split(/\r?\n/).map(name => name.trim()).filter(Boolean)
        } catch { return [] }
    }

    async hosts (): Promise<RemoteHost[]> {
        const groups = new Map<string, RemoteHost>()
        let localUser = ''
        try { localUser = userInfo().username } catch {
            localUser = process.env.USER || process.env.USERNAME || ''
        }
        localUser = localUser.trim() || t('登录时询问')
        const local: RemoteHost = {
            host: t('本机'),
            local: true,
            logins: [{ id: 'local', name: t('本机'), host: 'localhost', port: 22, user: localUser,
                readOnly: true, key: localLoginKey(localUser), local: true }],
        }
        for (const profile of await this.list(local.logins[0])) {
            if (profile.isTemplate || !profile.id) continue
            const resolved = this.profiles.getConfigProxyForProfile<SSHProfile>(profile)
            const { host, port, user } = resolved.options
            if (!host) continue
            const group: RemoteHost = groups.get(host) ?? { host, logins: [] }
            group.logins.push({
                id: profile.id, name: profile.name, host, port: port ?? 22, user: user ?? '',
                readOnly: !!profile.isBuiltin, key: loginKey(resolved),
            })
            groups.set(host, group)
        }
        const [distributions,running] = await Promise.all([this.distributions(),this.distributions(true)])
        const wsl: RemoteHost[] = distributions.map(distribution => {
            const name = 'WSL · ' + distribution
            return { host: name, local: true, logins: [{
                id: 'wsl:' + distribution, name, host: distribution, distribution, port: 22,
                defaultUser: running.includes(distribution)
                    ? wslLoginUser({profile:{options:{args:['-d',distribution]}}}) : undefined,
                user: '', readOnly: true, key: JSON.stringify(['wsl', distribution]), local: true,
            }] }
        })
        return [local, ...wsl, ...groups.values()]
    }

    openSettings (): void {
        this.app.openNewTabRaw({ type: SettingsTabComponent, inputs: { activeTab: 'profiles' } })
    }

    // Tabby exports its settings provider, but not its profile editor. Use the same
    // actions as Profiles & connections so the SSH plugin handles auth and storage.
    private async configure (action: 'newProfile'|'editProfile'|'deleteProfile', profile: PartialProfile<Profile>): Promise<void> {
        const providers = this.injector.get<SettingsTabProvider[]>(SettingsTabProvider as any, [])
        const type = providers.find(provider => provider.id === 'profiles')?.getComponentType()
        if (!type || typeof type.prototype[action] !== 'function') {
            this.openSettings()
            throw new Error(t('请在 Tabby 的配置与连接页面管理 SSH 配置'))
        }
        const factory = this.injector.get(ComponentFactoryResolver).resolveComponentFactory<ProfilesSettingsTabComponent>(type)
        const ref = factory.create(this.injector)
        try {
            await ref.instance[action](profile)
        } finally {
            ref.destroy()
        }
    }

    async add (host?: RemoteHost): Promise<void> {
        if(!this.profilesLoaded)await this.list()
        const cached=this.templateProfile
        const template=cached?{...cached,options:{...cached.options}}:undefined
        if (!template) throw new Error(t('找不到 Tabby SSH 配置模板'))
        if (host) {
            const ports = new Set(host.logins.map(login => login.port))
            template.options = { ...template.options, host: host.host, ...(ports.size === 1 ? { port: host.logins[0].port } : {}) }
        }
        await this.configure('newProfile', template)
    }


    private async resolve (login: RemoteLogin): Promise<PartialProfile<SSHProfile>> {
        const profile = (await this.list()).find(p => !p.isTemplate && p.id === login.id)
        if (!profile || loginKey(this.profiles.getConfigProxyForProfile<SSHProfile>(profile)) !== login.key) {
            throw new Error(t('SSH 配置已变更，请刷新后重试'))
        }
        return profile
    }

    async connectLocal (login: RemoteLogin, shellId?: string): Promise<void> {
        const profiles = await this.profiles.getProfiles({ includeBuiltin: true, clone: true })
        const local = login.distribution
            ? profiles.find(profile => !profile.isTemplate && matchesLocal(login, {profile})) ?? {
                type: 'local', name: login.name, options: {command: 'wsl.exe', args: ['--distribution', login.distribution, '--cd', '~']},
            }
            : profiles.find(p => this.isLocalShell(p) && (!shellId || p.id === shellId))
                ?? (!shellId && profiles.find(p => p.type === 'local' && p.isTemplate))
        if (!local) throw new Error(t('找不到本地终端配置'))
        if (!await this.profiles.openNewTabForProfile(local)) throw new Error(t('无法创建工作区终端'))
    }

    async manage (login: RemoteLogin, action: 'editProfile'|'deleteProfile'): Promise<void> {
        const profile = await this.resolve(login)
        if (profile.isBuiltin) throw new Error(t('导入的 SSH 配置为只读'))
        await this.configure(action, profile)
    }

    async removeHost (host: RemoteHost): Promise<void> {
        const editable = host.logins.filter(login => !login.readOnly)
        if (!editable.length) return
        if (editable.length === 1) return this.manage(editable[0], 'deleteProfile')
        const choice = await this.platform.showMessageBox({
            type: 'warning', message: t`删除以下 ${editable.length} 个 Tabby SSH 配置？`,
            detail: [host.host, ...editable.map(login => login.name)].join('\n'),
            buttons: [t('删除'), t('取消')], defaultId: 1, cancelId: 1,
        })
        if (choice.response !== 0) return
        const keys = new Set(editable.map(login => login.key))
        const current = (await this.hosts()).find(group => group.host === host.host)
        const ids = new Set(current?.logins.filter(login => !login.readOnly && keys.has(login.key)).map(login => login.id))
        if (ids.size !== keys.size) throw new Error(t('SSH 配置已变更，请刷新后重试'))
        await this.profiles.bulkDeleteProfiles(profile => profile.type === 'ssh' && !profile.isBuiltin && !profile.isTemplate &&
            !!profile.id && ids.has(profile.id))
        await this.config.save()
    }

    async connect (login: RemoteLogin, directory?: string): Promise<void> {
        if (login.local) {
            await this.connectLocal(login)
            return
        }
        const profile = await this.resolve(login)
        if (directory === undefined) {
            if (!await this.profiles.openNewTabForProfile(profile)) throw new Error(t('无法创建工作区终端'))
            return
        }
        // Supply the directory before SSH starts, using the same quoting and
        // login-script ordering as a restored workspace. Never save it to Tabby.
        const { scripts } = this.profiles.getConfigProxyForProfile<SSHProfile>(profile).options
        const arwWorkspace = { root: directory, mode: 'files' }
        const prepared = restoredWorkspaceProfile({ ...profile, options: { ...profile.options, scripts, arwWorkspace } })
        const params = await this.profiles.newTabParametersForProfile(prepared)
        if (!params) throw new Error(t('无法创建工作区终端'))
        const resolved = params.inputs?.profile ?? prepared
        params.inputs = { ...params.inputs, profile: { ...resolved, options: { ...resolved.options, arwWorkspace } } }
        this.app.openNewTab(params)
    }
}

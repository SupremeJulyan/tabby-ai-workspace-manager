import { cliWorkspaceFiles } from '../arw-cli/workspace-files'
import { gitRelayOperation } from '../adapters/git-relay-operation'
import { activityScope } from '../arw-cli/agent-activity'
import { isTerminalCommandMode, runTerminalCommand, setTerminalCommandMode, terminalCommandTarget, terminalRoute } from '../shared/terminal-command'
import type { BaseTerminalTabComponent } from 'tabby-terminal'
import { t } from '../shared/i18n'
import type { StartTransfer } from '../adapters/sftp-copy'
import { sftpCopy } from '../adapters/sftp-copy'
import { RemotePathGuard } from '../security/remote-path'
import { Subject } from 'rxjs'
import { redactSensitiveText } from '../shared/redact'
import { logOperation } from '../services/operation-log'
import { ConfigService } from 'tabby-core'
import { Workspace } from './workspace'
import { SavedWorkspace, registerActiveWorkspace, writeWorkspaceCatalog, workspaceCatalogPath } from '../arw-cli/workspace-catalog'
import { ForwardingServer } from '../arw-cli/forwarding-server'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { localWorkspace } from './workspace'
import type { SSHSession } from '../adapters/ssh-compat'
import { leafName, workspaceNames } from '../shared/workspace-name'

export interface ArwProject { id:string; name:string; root:string; agentId?:string }

export interface ProjectForwardingState {phase:'saved'|'starting'|'forwarding'|'error';logs:readonly string[]}

type Store = { projects?: Record<string,ArwProject[]> }
interface ProjectForwarding {
    server: ForwardingServer
    remote?: SSHSession
    client?: SSHSession['ssh']
    source?: object
    directory?: string
    configPath?: string
    unregister?:()=>Promise<void>
    retained: boolean
    closed?: { unsubscribe():void }
    ready: Promise<void>
    cleanup?: Promise<void>
}

/** Persists user-added projects per workspace in Tabby's config store. */
export class ProjectStore {
    readonly changed = new Subject<void>()
    private states = new Map<string,ProjectForwardingState>()
    state(id:string):ProjectForwardingState {return this.states.get(id)??{phase:'saved',logs:[]}}
    sessionPhase(remote:SSHSession):ProjectForwardingState['phase'] {
        let phase:ProjectForwardingState['phase']='saved'
        for(const [id,entry] of this.forwards){
            if(entry.remote!==remote)continue
            const current=this.state(id).phase
            if(current==='error')return current
            if(current==='forwarding'||phase==='saved')phase=current
        }
        return phase
    }
    private setState(id:string,phase:ProjectForwardingState['phase'],operation?:string,error?:unknown):void {
        const previous=this.state(id)
        let logs=[...previous.logs]
        if(error!==undefined){
            const detail=typeof (error as {stack?:unknown})?.stack==='string'?(error as {stack:string}).stack:String(error)
            let safe=redactSensitiveText(detail)
            try{const token=this.forwards.get(id)?.server.connection.token;if(token)safe=safe.replaceAll(token,'<hidden>')}catch{}
            logs=[...logs,t`${new Date().toLocaleString()} · ${operation??t('转发')}\n${safe.slice(0,8000)}`].slice(-5)
        }
        if(previous.phase===phase&&error===undefined)return
        this.states.set(id,{phase,logs});this.changed.next()
    }
    private disposed = false
    private catalogWrite: Promise<void> = Promise.resolve()
    private forwards = new Map<string,ProjectForwarding>()
    private closing = new Set<Promise<void>>()
    private aiUsers = new Map<string,number>()
    constructor (private config: ConfigService, private catalogFile?: string, private startTransfer?: StartTransfer) {}
    connection (id: string, source?: object): string|undefined {
        const entry=this.forwards.get(id)
        return entry && (!source || entry.source === source) && (!entry.remote || entry.remote.open) ? entry.configPath : undefined
    }
    private cleanup (entry: ProjectForwarding): Promise<void> {
        return entry.cleanup ??= (async()=>{
            entry.closed?.unsubscribe()
            try {
                await entry.unregister?.()
            } finally {
                try { await entry.server.stop() }
                finally {
                    try { if (entry.directory) await rm(entry.directory,{recursive:true,force:true}) }
                    finally { if (entry.retained) { entry.retained=false;entry.remote?.unref() } }
                }
            }
        })()
    }
    private retries = new Map<string,Promise<void>>()
    retry(project:ArwProject,workspace:Workspace,remote?:SSHSession,source?:object):Promise<void> {
        const pending=this.retries.get(project.id)
        if(pending)return pending
        const attempt=Promise.resolve().then(async()=>{
            const current=this.forwards.get(project.id)
            if(current&&!current.server.pauseWhenIdle())throw new Error(t('仍有请求正在执行，请稍后重试'))
            await this.close(project.id,undefined,true)
            await this.open(project,workspace,remote,source)
        }).finally(()=>{if(this.retries.get(project.id)===attempt)this.retries.delete(project.id)})
        this.retries.set(project.id,attempt)
        return attempt
    }
    async openTerminal(source:BaseTerminalTabComponent<any>,workspace:Workspace,remote?:SSHSession):Promise<void> {
        const target=terminalCommandTarget(source)
        if(!target)return
        const session=source.session
        const stop=()=>{if(!target.signal.aborted)setTerminalCommandMode(source,false)}
        const closed=session?.destroyed$?.subscribe(stop)
        const detached=source.destroyed$?.subscribe(stop)
        const changed=source.sessionChanged$?.subscribe(()=>{if(source.session!==session)stop()})
        target.signal.addEventListener('abort',()=>{
            closed?.unsubscribe();detached?.unsubscribe();changed?.unsubscribe()
            void this.close(target.id,undefined,true).finally(()=>this.states.delete(target.id)).catch(()=>undefined)
        },{once:true})
        const project={id:target.id,name:workspace.name,root:workspace.root}
        try{
            await this.open(project,{...workspace,id:target.id},remote,source,true)
            if(source.session!==session||!session?.open||!this.connection(target.id,source))stop()
        }catch(error){stop();throw error}
    }
    openTransient(project:ArwProject,workspace:Workspace,remote:SSHSession,source?:object):Promise<void> {
        return this.open(project,workspace,remote,source,true)
    }
    async open(project:ArwProject,workspace:Workspace,remote?:SSHSession,source?:object,transient=false):Promise<void> {
        const client=remote?.ssh
        for(let attempt=0;;attempt++){
            try{return await this.openOnce(project,workspace,remote,source,transient)}
            catch(error){
                if(attempt>=2||this.disposed||!remote?.open||remote.ssh!==client
                    ||(source&&'sshSession' in source&&source.sshSession!==remote))throw error
                await new Promise(resolve=>setTimeout(resolve,250*(attempt+1)))
            }
        }
    }
    private async openOnce (project: ArwProject, workspace: Workspace, remote?: SSHSession, source?: object,transient=false): Promise<void> {
        const saved=()=>Object.values(this.store.projects ?? {}).some(projects=>Array.isArray(projects)&&projects.some(entry=>entry.id===project.id))
        if (this.disposed || !transient&&!saved()) return
        const terminal=transient&&project.id.startsWith('terminal:')
        if(terminal&&(!source||terminalCommandTarget(source)?.id!==project.id))return
        if (workspace.kind === 'local'&&!terminal) { await this.close(project.id); return }
        const current=this.forwards.get(project.id)
        const ownerCurrent=!current?.source||!('sshSession' in current.source)||current.source.sshSession===current.remote
        if (current && (remote
            ? current.remote?.open && current.client===current.remote.ssh && ownerCurrent
                && (current.remote===remote || Boolean(source&&current.source&&source!==current.source))
            : !current.remote)) return current.ready
        if (current) await this.close(project.id,new Error(t('替换失效的 SSH 转发')))
        if(this.disposed||!transient&&!saved())return
        if (workspace.kind==='remote' && !remote?.open) {
            const error=new Error(t('SSH 会话已断开'));this.setState(project.id,'error',t('启动转发'),error);throw error
        }
        const cliFiles=cliWorkspaceFiles(workspace)
        const entry:ProjectForwarding={remote,client:remote?.ssh,source,retained:false,ready:Promise.resolve(),server:new ForwardingServer({
            activityScope:remote&&source?activityScope(source):undefined,
            workspace:{id:project.id,root:workspace.root,host:workspace.host},
            terminalOnly:()=>terminal||Boolean(source&&isTerminalCommandMode(source)),
            onRequestFinished:(operation,error)=>{
                if(this.forwards.get(project.id)!==entry||this.disposed)return
                this.setState(project.id,error===undefined?'forwarding':'error',operation,error)
            },
            git: remote?gitRelayOperation(remote,workspace.root,join(dirname(this.catalogFile??workspaceCatalogPath()),'git-relay')):undefined,
            copy: remote ? sftpCopy(() => remote.openSFTP(), new RemotePathGuard(workspace.root, (command, signal) => workspace.run(command, signal)), this.startTransfer) : undefined,
            list:async(path,signal)=>{signal.throwIfAborted();return {entries:await cliFiles.list(path)}},
            fileSize:workspace.fileSize?workspace.fileSize.bind(workspace):undefined,
            readRange:workspace.readByteRange?((path,offset,length,signal)=>workspace.readByteRange!(path,offset,length,signal)):undefined,
            read:async(path,signal)=>{signal.throwIfAborted();return {path,...await cliFiles.read(path,signal)}},
            write:async(path,content,signal,expectedHash)=>{signal.throwIfAborted();return {path,...await cliFiles.write(path,content,expectedHash,signal)}},
            run:(command,signal,options)=>{
                if(terminal&&(!source||terminalCommandTarget(source)?.id!==project.id))throw new Error('Terminal mode stopped')
                return source&&isTerminalCommandMode(source)
                    ?runTerminalCommand(source as BaseTerminalTabComponent<any>,null,command,signal,options?.maxBytes)
                    :workspace.run(command,signal,options)
            },
            validateCommand:workspace.validateCommand?.bind(workspace),
        }, this.catalogFile ? join(dirname(this.catalogFile), 'audit.jsonl') : undefined)}
        this.forwards.set(project.id,entry)
        this.setState(project.id,'starting')
        const cancelled=()=>{
            if(this.forwards.get(project.id)!==entry)return true
            if((!remote||remote.open&&remote.ssh===entry.client)&&(transient||saved()))return false
            this.forwards.delete(project.id)
            this.setState(project.id,'saved')
            return true
        }
        entry.ready=(async()=>{
            try {
                if (remote) {
                    remote.ref();entry.retained=true
                    entry.closed=remote.willDestroy$.subscribe(()=>{if(this.forwards.get(project.id)===entry)void this.close(project.id,new Error(t('来源 SSH 连接已断开'))).catch(()=>undefined)})
                }
                await entry.server.start()
                entry.directory=await mkdtemp(join(tmpdir(),'arw-project-'))
                const configPath=join(entry.directory,'connection.json')
                await writeFile(configPath,JSON.stringify(entry.server.connection),{mode:0o600,flag:'wx'})
                if(cancelled()){
                    await this.cleanup(entry);await this.syncCatalog();return
                }
                entry.configPath=configPath
                const profileOptions=remote?.profile?.options
                entry.unregister=await registerActiveWorkspace(this.catalogFile??workspaceCatalogPath(),{
                    workspaceId:project.id,workspaceRoot:workspace.root,name:project.name,host:workspace.host,
                    port:profileOptions?.port??22,user:remote?.authUsername??profileOptions?.user,
                    ...(terminal&&!remote&&source?{terminalRoute:terminalRoute(source)}:{}),
                    status:'forwarded',configPath,
                })
                if(!transient)await this.syncCatalog()
                if(cancelled()){
                    await this.cleanup(entry);await this.syncCatalog();return
                }
                this.setState(project.id,'forwarding')
            } catch (error) {
                const active=this.forwards.get(project.id)===entry
                if (active) {this.setState(project.id,'error',t('启动转发'),error);this.forwards.delete(project.id)}
                await this.cleanup(entry)
                await this.syncCatalog()
                if (active) throw error
            }
        })()
        return entry.ready
    }
    async close (id: string, error?:unknown, force=false): Promise<void> {
        if(this.aiUsers.has(id)&&error===undefined&&!force)return
        const entry=this.forwards.get(id)
        if (!entry) return
        this.forwards.delete(id)
        // A forward stops being discoverable before its cleanup and catalog write finish.
        const closing=(async()=>{
            await entry.ready.catch(()=>undefined)
            await this.cleanup(entry)
            await this.syncCatalog()
        })().finally(()=>this.closing.delete(closing))
        this.closing.add(closing)
        this.setState(id,error===undefined?'saved':'error',t('连接关闭'),error)
        await closing
    }
    retainForAi(id:string):()=>void {
        this.aiUsers.set(id,(this.aiUsers.get(id)??0)+1)
        let released=false
        return ()=>{
            if(released)return
            released=true
            const count=(this.aiUsers.get(id)??1)-1
            if(count>0)this.aiUsers.set(id,count)
            else {
                this.aiUsers.delete(id)
                void this.close(id).catch(error=>logOperation('关闭 AI 工作区转发',{id,error:String(error)}))
            }
        }
    }
    hasAiUsers(id:string):boolean {return this.aiUsers.has(id)}
    findRemoteProject(workspace:Workspace,remote:SSHSession):ArwProject|undefined {
        const identity=JSON.stringify([remote.profile.options.host,remote.profile.options.port??22,
            remote.authUsername??remote.profile.options.user??''])
        return this.store.projects?.[`remote:${identity}`]?.find(project=>project.root===workspace.root)
    }
    async restoreLocal (): Promise<void> {
        for (const [key,projects] of Object.entries(this.store.projects ?? {})) {
            if (!key.startsWith('local:') || !Array.isArray(projects)) continue
            for (const project of projects) await this.open(project,localWorkspace(project.root))
        }
        if(!this.disposed)await this.syncCatalog()
    }
    async ngOnDestroy (): Promise<void> {
        this.disposed=true
        this.aiUsers.clear()
        const active=[...this.forwards.keys()].map(id=>this.close(id))
        const results=await Promise.allSettled([...active,...this.closing])
        await this.catalogWrite
        const failed=results.find(result=>result.status==='rejected')
        if(failed)throw failed.reason
    }
    syncCatalog (): Promise<void> {
        if (!this.catalogFile) return Promise.resolve()
        const file=this.catalogFile
        this.catalogWrite=this.catalogWrite.catch(()=>undefined).then(async()=>{
            const workspaces: SavedWorkspace[]=[]
            for (const [key,projects] of Object.entries(this.store.projects ?? {})) {
                if (!Array.isArray(projects)) continue
                const separator=key.indexOf(':'),kind=key.slice(0,separator),identity=key.slice(separator+1)
                if (kind!=='remote') continue
                let host=identity,port:number|undefined,user:string|undefined
                if (kind==='remote' && identity.startsWith('[')) {
                    try { [host,port,user]=JSON.parse(identity) } catch { continue }
                }
                const names=workspaceNames(projects.map(project=>({kind:'remote',root:project.root})),false)
                for (const [index,project] of projects.entries()) {
                    const configPath=this.connection(project.id)
                    workspaces.push({workspaceId:project.id,workspaceRoot:project.root,name:names[index],
                        host,...(port===undefined?{}:{port}),...(user===undefined?{}:{user}),
                        status:configPath?'forwarded':'saved',...(configPath?{configPath}:{})})
                }
            }
            await writeWorkspaceCatalog(file,workspaces)
        })
        return this.catalogWrite
    }
    private get store (): Store { return this.config.store.omw ??= {} }
    private key (workspace: Workspace): string {
        return `${workspace.kind}:${workspace.host}`
    }
    list (workspace: Workspace): ArwProject[] {
        const projects = this.store.projects?.[this.key(workspace)]
        return Array.isArray(projects) ? projects : []
    }
    async add (workspace: Workspace, root: string): Promise<ArwProject|undefined> {
        const projects = this.store.projects ?? {}
        const key = this.key(workspace)
        const current = Array.isArray(projects[key]) ? projects[key] : []
        if (current.some(project => project.root === root)) return undefined
        const project = { id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2,8)}`, root,
            name: leafName(root) }
        this.store.projects = { ...projects, [key]: [...current, project] }
        await this.config.save()
        await this.syncCatalog()
        return project
    }
    /** Save the directory a terminal opened in, so the sidebar always has a workspace to enter. */
    async ensure (workspace: Workspace, root: string): Promise<ArwProject|undefined> {
        const existing = this.list(workspace).find(project => project.root === root)
        if (existing) return existing
        const project = await this.add(workspace, root)
        if (project) this.changed.next()
        return project
    }
    async setAgent (workspace:Workspace,projectId:string,agentId:string):Promise<void> {
        const projects=this.store.projects
        if(!projects)throw new Error(t('工作区不存在'))
        const key=this.key(workspace),current=projects[key]??[]
        if(!current.some(project=>project.id===projectId))throw new Error(t('工作区不存在'))
        this.store.projects={...projects,[key]:current.map(project=>project.id===projectId?{...project,agentId}:project)}
        await this.config.save()
        this.changed.next()
    }
    async remove (workspace: Workspace, project: ArwProject): Promise<void> {
        const projects = this.store.projects
        if (!projects) return
        const key = this.key(workspace)
        this.store.projects = { ...projects, [key]: (projects[key] ?? []).filter(entry => entry.id !== project.id) }
        this.aiUsers.delete(project.id)
        await this.close(project.id,new Error(t('工作区已移除')))
        this.states.delete(project.id);this.changed.next()
        await this.config.save()
        await this.syncCatalog()
    }
}

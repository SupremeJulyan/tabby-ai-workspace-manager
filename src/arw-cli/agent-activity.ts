import { randomUUID } from 'node:crypto'
import { commands } from './commands'
import { redactSensitiveText } from '../shared/redact'
import { leafName } from '../shared/workspace-name'

export class ActivityAborted extends Error {
    constructor() { super('ARW activity stopped by the user.') }
}

export type ActivityStatus = 'running'|'success'|'error'|'denied'|'aborted'
export interface AgentActivity {
    terminalScope?: string
    id: number
    operation: string
    category: 'read'|'write'|'command'
    abort?: () => void
    aborting?: boolean
    status: ActivityStatus
    workspaceId: string
    root: string
    name?: string
    host: string
    command?: string
    path?: string
    startedAt: number
    durationMs?: number
    exitCode?: number
    error?: string
    loadDiff?: () => Promise<string>
    snapshotId?: string
    snapshotExpired?: boolean
    restored?: boolean
    restore?: () => Promise<void>
}

function safeText (text: string): string {
    return redactSensitiveText(text).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').slice(0, 2048)
}

export class AgentActivityStore {
    private events: AgentActivity[] = []
    private listeners = new Set<()=>void>()
    private sequence = 0
    private owners=new WeakMap<AgentActivity,object>()
    private expiredSnapshots = new Set<string>()
    constructor (private limit = 200, private now = () => Date.now()) {}
    snapshot (terminalScope?: string): AgentActivity[] { return this.events.filter(event => terminalScope === undefined || event.terminalScope === terminalScope).map(event => ({...event})).reverse() }
    forScopes(scopes:ReadonlySet<string>):AgentActivity[] {
        return this.events.filter(event=>event.terminalScope&&scopes.has(event.terminalScope)).reverse()
    }
    releaseOwner(owner:object):void {
        const ids=this.events.filter(event=>this.owners.get(event)===owner&&event.snapshotId).map(event=>event.snapshotId!)
        if(ids.length)this.expireSnapshots(ids)
    }
    subscribe (listener: ()=>void): ()=>void {
        this.listeners.add(listener)
        return () => { this.listeners.delete(listener) }
    }
    start (workspace: {id:string;root:string;host:string}, input: {name?:unknown;arguments?:unknown}, terminalScope?: string, abort?: () => void): number {
        const args = input.arguments && typeof input.arguments === 'object' ? input.arguments as Record<string, unknown> : {}
        const operation = typeof input.name === 'string' && Object.values(commands).some(command => command.tool === input.name) ? input.name : 'invalid'
        const pathValue = (key:string):string|undefined => typeof args[key] === 'string' ? args[key] : undefined
        const event: AgentActivity = {terminalScope, id: ++this.sequence, operation,
            category: ['run_remote_command','arw_cli_batch'].includes(operation) ? 'command' : ['remote_write', 'remote_edit', 'remote_create', 'remote_create_file', 'remote_create_dir', 'remote_delete', 'remote_chmod', 'remote_move', 'remote_upload', 'remote_download', 'remote_git_pull', 'remote_git_push'].includes(operation) ? 'write' : 'read',
            status: 'running', workspaceId: safeText(workspace.id), root: safeText(workspace.root), name: safeText(leafName(workspace.root)), host: safeText(workspace.host),
            startedAt: this.now(), command: typeof args.command === 'string' ? safeText(args.command) : undefined,
            path: ['path', 'remotePath', 'sourcePath', 'targetPath', 'localPath']
                .map(pathValue)
                .filter((value):value is string => value !== undefined)
                .map(safeText)
                .join(' → ') || undefined}
        if (abort) event.abort = () => {
            if (event.status !== 'running' || !event.abort) return
            event.abort = undefined
            event.aborting = true
            abort()
            this.emit()
        }
        this.events.push(event)
        this.trimHistory()
        this.emit()
        return event.id
    }
    private trimHistory (): void {
        if (this.events.length <= this.limit) return
        const index = this.events.findIndex(event => event.status !== 'running')
        if (index >= 0) this.events.splice(index, 1)
    }
    endExecution (id: number): void {
        const event = this.events.find(candidate => candidate.id === id)
        if (event?.abort) event.abort = undefined
    }
    finish (id: number, result?: unknown, error?: unknown, denied = false, loadDiff?: () => Promise<string>, restore?: () => Promise<void>, owner?:object): void {
        const event = this.events.find(candidate => candidate.id === id)
        if (!event || event.status !== 'running') return
        const value = result && typeof result === 'object' ? result as Record<string, unknown> : {}
        event.exitCode = typeof value.exitCode === 'number' ? value.exitCode : undefined
        event.snapshotId = typeof value.snapshotId === 'string' ? value.snapshotId : undefined
        event.snapshotExpired = event.snapshotId !== undefined && this.expiredSnapshots.has(event.snapshotId)
        if (!event.snapshotExpired) {
            if(owner&&event.snapshotId)this.owners.set(event,owner)
            event.loadDiff = loadDiff
            event.restore = restore
        }
        event.abort = undefined
        event.aborting = false
        const failed = error !== undefined || value.status === 'error'
            || (Array.isArray(value.results) && value.results.some(result => result?.ok === false))
            || (event.exitCode !== undefined && event.exitCode !== 0)
        event.status = value.code === 'ARW_ABORTED' ? 'aborted' : denied ? 'denied' : failed ? 'error' : 'success'
        this.trimHistory()
        event.durationMs = Math.max(0, this.now() - event.startedAt)
        if (error !== undefined) event.error = safeText(error instanceof Error ? error.message : String(error))
        this.emit()
    }
    markRestored(id:string):void {
        for(const event of this.events)if(event.snapshotId===id)event.restored=true
        this.expireSnapshots([id])
    }
    expireSnapshots (ids: string[]): void {
        for (const id of ids) this.expiredSnapshots.add(id)
        const expired = new Set(ids)
        let changed = false
        for (const event of this.events) {
            if (!event.snapshotId || !expired.has(event.snapshotId)) continue
            event.snapshotExpired = true
            event.loadDiff = undefined
            event.restore = undefined
            changed = true
        }
        while (this.expiredSnapshots.size > this.limit) {
            this.expiredSnapshots.delete(this.expiredSnapshots.values().next().value!)
        }
        if (changed) this.emit()
    }
    clear (terminalScope?: string): void {
        this.events = this.events.filter(event => event.status === 'running' || (terminalScope !== undefined && event.terminalScope !== terminalScope))
        this.emit()
    }
    private emit (): void {
        for (const listener of this.listeners) { try { listener() } catch {} }
    }
}

export const agentActivity = new AgentActivityStore()

const terminalScopes = new WeakMap<object, string>()
export function activityScope (terminal: object): string {
    let scope = terminalScopes.get(terminal)
    if (!scope) { scope = randomUUID(); terminalScopes.set(terminal, scope) }
    return scope
}

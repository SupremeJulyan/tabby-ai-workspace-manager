import type { AppService } from 'tabby-core'
import { isSshTab, type SSHSession, type SSHTabComponent } from './ssh-compat'
import { workspaceTerminalId } from '../shared/workspace-pane-visibility'
import { logOperation } from '../services/operation-log'

type Tab = SSHTabComponent

function connectionKey (tab: Tab): string {
    const { id, options } = tab.profile
    return JSON.stringify([id, options.host, options.port ?? 22, options.user, options.jumpHost,
        options.proxyCommand, options.socksProxyHost, options.socksProxyPort,
        options.httpProxyHost, options.httpProxyPort])
}

// Tabby creates and owns a separate SSHShellSession (and ref) for every pane.
// Only share the authenticated transport, including while a login is pending.
export class WorkspaceSshConnections {
    private connecting = new WeakMap<Tab, Promise<SSHSession>>()
    private reconnecting = new WeakMap<Tab, Promise<void>>()
    private closed = new WeakSet<SSHSession>()
    private detachHandlers = new Map<Tab, () => void>()

    constructor (private app: AppService) {}

    private peers (tab: Tab): Tab[] {
        const split = this.app.getParentTab?.(tab)
        if (!split || !tab.profile?.id) return []
        const key = connectionKey(tab)
        const panes = split.getAllTabs().filter(isSshTab).filter(pane => pane.profile && connectionKey(pane) === key)
        const anchor = panes.find(pane => !workspaceTerminalId(pane))
        if (tab !== anchor && !workspaceTerminalId(tab)) return []
        return panes.filter(pane => pane !== tab && (pane === anchor || workspaceTerminalId(pane)))
    }

    attach (tab: Tab): void {
        if (this.detachHandlers.has(tab) || typeof tab.setupOneSession !== 'function' || typeof tab.reconnect !== 'function') return
        const setup = tab.setupOneSession
        const reconnect = tab.reconnect
        tab.setupOneSession = (injector, profile, multiplex = true) => {
            // Jump hosts and calls for other profiles keep Tabby's own connection handling.
            if (profile !== tab.profile) return setup.call(tab, injector, profile, multiplex)
            const peers = this.peers(tab)
            for (const peer of peers) {
                const session = peer.sshSession
                if (session?.open && !this.closed.has(session)) return Promise.resolve(session)
            }
            for (const peer of [tab, ...peers]) {
                const pending = this.connecting.get(peer)
                if (pending) return pending
            }
            const pending = setup.call(tab, injector, profile, multiplex).then(session => {
                // Some Tabby versions leave open=true after willDestroy$.
                session.willDestroy$.subscribe(() => this.closed.add(session))
                return session
            }).finally(() => this.connecting.delete(tab))
            this.connecting.set(tab, pending)
            return pending
        }
        tab.reconnect = () => {
            const pending = this.reconnecting.get(tab)
            if (pending) return pending
            const previous = tab.sshSession
            const attempt = Promise.resolve().then(() => reconnect.call(tab)).then(async () => {
                if (!previous || previous === tab.sshSession || !tab.sshSession?.open || !tab.session?.open) return
                if (previous.open && !this.closed.has(previous)) return
                // Reopen only shells lost with this transport. Leave deliberate disconnects alone.
                await Promise.all(this.peers(tab).map(async peer => {
                    if (peer.sshSession !== previous || this.reconnecting.has(peer) || !this.detachHandlers.has(peer)) return
                    if ((peer as unknown as {isDisconnectedByHand?: boolean}).isDisconnectedByHand) return
                    try { await peer.reconnect() }
                    catch (error) { logOperation('恢复工作区终端', { error: String(error) }) }
                }))
            }).finally(() => this.reconnecting.delete(tab))
            this.reconnecting.set(tab, attempt)
            return attempt
        }
        this.detachHandlers.set(tab, () => {
            tab.setupOneSession = setup
            tab.reconnect = reconnect
            this.detachHandlers.delete(tab)
        })
    }

    detach (tab: Tab): void { this.detachHandlers.get(tab)?.() }
    dispose (): void { for (const detach of this.detachHandlers.values()) detach() }
}

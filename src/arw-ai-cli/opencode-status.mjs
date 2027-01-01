import { writeSync } from 'node:fs'

// OpenCode server plugins do not own the terminal. Observe only the foreground TUI
// route, never tool output, prompts or the status of an unrelated child session.
export default {
    id: 'tabby-program-status',
    async tui(api) {
        if (!process.env.ARW_AGENT_COMMAND) return
        let previous, active, result
        const report = state => {
            if (previous === state) return
            try {
                writeSync(1, `\x1b]7501;app=opencode:state=${state}\x07`)
                previous = state
            } catch { /* The terminal may already have disconnected. */ }
        }
        function refresh() {
            const route = api.route.current
            const id = route.name === 'session' ? route.params.sessionID : undefined
            if (id !== active) { active = id; result = undefined }
            const session = api.state.session
            if (api.ui.dialog.open || (id && (session.permission(id).length || session.question(id).length))) return report('blocked')
            if (!api.state.ready) return report('clear')
            if (route.name === 'home') return report('idle')
            if (!id || !session.get(id)) return report('clear')
            const status = session.status(id)?.type
            if (status === 'busy' || status === 'retry') {
                if (result !== 'error') result = 'done'
                return report('working')
            }
            report(result ?? 'idle')
        }
        const offStatus = api.event.on('session.status', ({properties}) => {
            if (active && properties.sessionID === active && properties.status.type === 'busy') result = 'done'
        })
        const offError = api.event.on('session.error', ({properties}) => {
            if (active && properties.sessionID === active) { result = 'error'; report('error') }
        })
        // The route and dialog stack can change without any server event.
        const timer = setInterval(refresh, 200)
        api.lifecycle.onDispose(() => { clearInterval(timer); offStatus(); offError(); report('clear') })
        refresh()
    },
}

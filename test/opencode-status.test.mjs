import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

// Capture the actual OSC bytes on a private stdout so the runner's terminal is not affected.
test('OpenCode TUI reports only its foreground session, clears on disposal and never reads messages',()=>{
    const plugin=new URL('../dist/opencode-status.mjs',import.meta.url)
    const result=spawnSync(process.execPath,['--input-type=module','-e',`
        import assert from 'node:assert/strict'
        import plugin from ${JSON.stringify(plugin.href)}
        let refresh,dispose,busy=false,permission=false,question=false
        const hooks=new Map(),dialog={open:false},route={current:{name:'home'}}
        const session={get:()=>({}),status:()=>({type:busy?'busy':'idle'}),
            permission:()=>permission?[{}]:[],question:()=>question?[{}]:[]}
        globalThis.setInterval=fn=>{refresh=fn;return 1}
        globalThis.clearInterval=()=>{refresh=undefined}
        await plugin.tui({route,ui:{dialog},state:{ready:true,session},
            lifecycle:{onDispose:fn=>{dispose=fn}},
            event:{on:(name,fn)=>{hooks.set(name,fn);return ()=>hooks.delete(name)}}})
        refresh();dialog.open=true;refresh();dialog.open=false
        route.current={name:'session',params:{sessionID:'main'}};busy=true;refresh()
        permission=true;refresh();permission=false;question=true;refresh();question=false;refresh()
        busy=false;refresh()
        hooks.get('session.error')({properties:{sessionID:'child'}});refresh()
        hooks.get('session.error')({properties:{sessionID:'main'}});refresh()
        route.current={name:'session',params:{sessionID:'other'}};refresh()
        dispose();assert.equal(hooks.size,0);assert.equal(refresh,undefined)
    `],{encoding:'utf8',env:{...process.env,ARW_AGENT_COMMAND:'opencode'},timeout:5000})
    assert.equal(result.status,0,result.stderr)
    const states=['idle','blocked','working','blocked','working','done','error','idle','clear']
    assert.equal(result.stdout,states.map(state=>`\x1b]7501;app=opencode:state=${state}\x07`).join(''))
})

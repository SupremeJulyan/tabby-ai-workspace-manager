import { ipcFetch } from '../src/arw-cli/ipc-client';
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentActivityStore, agentActivity, activityScope } from '../src/arw-cli/agent-activity'
import { ForwardingServer } from '../src/arw-cli/forwarding-server'

const workspace = {id:'activity-fixture', root:'/project', host:'fixture'}

test('activity tracks concurrent requests, durations, failures, and redacts metadata only', () => {
    let now = 100
    const store = new AgentActivityStore(200, () => now)
    let updates = 0
    const unsubscribe = store.subscribe(() => { updates++ })
    store.subscribe(() => { throw new Error('UI must not break execution') })
    const first = store.start(workspace, {name:'run_remote_command', arguments:{command:'echo --token secret', content:'file body'}})
    const second = store.start(workspace, {name:'remote_write', arguments:{path:'/project/test', content:'private body'}})
    now = 150
    store.finish(second, {content:'private response'})
    store.finish(first, {exitCode:2, stdout:'private stdout'})
    const events = store.snapshot()
    assert.equal(events[0].category, 'write')
    assert.equal(events[0].status, 'success')
    assert.equal(events[1].status, 'error')
    assert.equal(events[1].exitCode, 2)
    assert.equal(events[1].durationMs, 50)
    assert.doesNotMatch(JSON.stringify(events), /secret|private|file body/)
    events[0].status = 'denied'
    assert.equal(store.snapshot()[0].status, 'success')
    unsubscribe()
    const count = updates
    store.clear()
    assert.equal(updates, count)
    assert.deepEqual(store.snapshot(), [])
})

test('activity history is bounded and clearing preserves running requests', () => {
    const store = new AgentActivityStore(2)
    const removed = store.start(workspace, {name:'remote_read'})
    const completed = store.start(workspace, {name:'remote_list'})
    const running = store.start(workspace, {name:'run_remote_command'})
    store.finish(removed)
    store.finish(completed)
    assert.equal(store.snapshot().length, 2)
    store.clear()
    assert.deepEqual(store.snapshot().map(event => event.id), [running])
    store.finish(running, undefined, new Error('TOKEN=private'), true)
    assert.equal(store.snapshot()[0].status, 'denied')
    assert.doesNotMatch(store.snapshot()[0].error!, /private/)
})

test('real forwarding populates activities without replacing or clearing security audit', async context => {
    const directory = await mkdtemp(join(tmpdir(), 'arw-activity-'))
    const audit = join(directory, 'audit.jsonl')
    const server = new ForwardingServer({workspace, activityScope:'forwarding-fixture', list:async()=>({}), read:async()=>({}), write:async()=>({}), run:async()=>({exitCode:7, stdout:'never displayed'})}, audit)
    context.after(async()=>{ await server.stop(); await rm(directory,{recursive:true,force:true}) })
    await server.start()
    const request = async(command:string) => {
        const response = await ipcFetch(server.connection, {method:'POST', body:JSON.stringify({name:'run_remote_command', arguments:{workspaceId:workspace.id, command}})})
        return response.json() as Promise<any>
    }
    await request('git status')
    assert.equal(agentActivity.snapshot()[0].status, 'error')
    assert.equal(agentActivity.snapshot()[0].exitCode, 7)
    assert.equal(agentActivity.snapshot('forwarding-fixture')[0].exitCode,7)
    assert.deepEqual(agentActivity.snapshot('another-terminal'),[])
    assert.equal((await request('sudo true')).result.code, 'POLICY_DENIED')
    assert.equal(agentActivity.snapshot()[0].status, 'denied')
    const before = await readFile(audit, 'utf8')
    agentActivity.clear()
    assert.equal(await readFile(audit, 'utf8'), before)
    assert.match(before, /"outcome":"denied"/)
})


test('remote terminals isolate history and clearing even on the same host and workspace', () => {
    const first={}, second={}
    const a=activityScope(first), b=activityScope(second)
    assert.equal(activityScope(first),a)
    assert.notEqual(a,b)
    const store=new AgentActivityStore()
    const one=store.start(workspace,{name:'remote_read'},a)
    const two=store.start(workspace,{name:'remote_read'},b)
    const running=store.start(workspace,{name:'run_remote_command'},a)
    store.finish(one);store.finish(two)
    assert.deepEqual(store.snapshot(a).map(event=>event.id),[running,one])
    assert.deepEqual(store.snapshot(b).map(event=>event.id),[two])
    store.clear(a)
    assert.deepEqual(store.snapshot(a).map(event=>event.id),[running])
    assert.deepEqual(store.snapshot(b).map(event=>event.id),[two])
})


test('batch operations use the command filter and registered tools remain valid',()=>{
    const store=new AgentActivityStore()
    const batch=store.start(workspace,{name:'arw_cli_batch'})
    assert.equal(store.snapshot()[0].category,'command')
    assert.equal(store.snapshot()[0].operation,'arw_cli_batch')
    store.finish(batch)
    store.start(workspace,{name:'unknown_tool'})
    assert.equal(store.snapshot()[0].operation,'invalid')
})

test('download and path-based ARW operations appear as file changes in activity',()=>{
    const store=new AgentActivityStore()
    const download=store.start(workspace,{name:'remote_download',arguments:{action:'open-read',path:'/project/archive.zip'}})
    const move=store.start(workspace,{name:'remote_move',arguments:{sourcePath:'/project/old.txt',targetPath:'/project/new.txt'}})
    const events=store.snapshot()
    assert.equal(events[0].category,'write')
    assert.equal(events[0].path,'/project/old.txt → /project/new.txt')
    assert.equal(events[1].category,'write')
    assert.equal(events[1].path,'/project/archive.zip')
    store.finish(download)
    store.finish(move)
})

test('stopping a batch or its active item cancels just that request and skips remaining commands', {timeout:10000}, async context => {
    const directory = await mkdtemp(join(tmpdir(), 'arw-stop-'))
    const audit = join(directory, 'audit.jsonl')
    const scope = 'stop-batch'
    const calls:string[] = []
    let started:()=>void
    const server = new ForwardingServer({workspace, activityScope:scope, list:async()=>({}), read:async()=>({}), write:async()=>({}),
        async run(command, signal) {
            calls.push(command)
            if (command === 'sleep 10') {
                started()
                await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), {once:true}))
            }
            return {exitCode:0, stdout:command, stderr:''}
        }
    }, audit)
    context.after(async()=>{ await server.stop(); agentActivity.clear(scope); await rm(directory,{recursive:true,force:true}) })
    await server.start()
    const request = async(name:string, args:object) => {
        const response = await ipcFetch(server.connection, {method:'POST', body:JSON.stringify({name, arguments:{workspaceId:workspace.id, ...args}})})
        return (await response.json() as any).result
    }
    for (const target of ['arw_cli_batch','run_remote_command']) {
        const ready = new Promise<void>(resolve => {started=resolve})
        const pending = request('arw_cli_batch',{operations:['sleep 10','echo skipped'].map(command=>({command:'exec',arguments:{command}}))})
        await ready
        const stop = agentActivity.snapshot(scope).find(entry=>entry.status==='running' && entry.operation===target)!.abort!
        assert.equal((await request('run_remote_command',{command:'pwd'})).exitCode,0)
        stop()
        stop()
        const result = await pending
        assert.equal(result.code,'ARW_ABORTED')
        assert.equal(result.exitCode,130)
        assert.equal(result.retryable,false)
        assert.ok(agentActivity.snapshot(scope).every(entry=>!entry.abort && entry.status!=='running'))
    }
    assert.deepEqual(calls,['sleep 10','pwd','sleep 10','pwd'])
    assert.equal(agentActivity.snapshot(scope).filter(entry=>entry.status==='aborted').length,4)
    assert.equal((await readFile(audit,'utf8')).match(/"outcome":"aborted"/g)?.length,4)
})

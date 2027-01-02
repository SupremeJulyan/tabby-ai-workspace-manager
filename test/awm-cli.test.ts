import assert from 'node:assert/strict'
import { connect } from 'node:net'
import test from 'node:test'
import { Subject } from 'rxjs'
import { parse, socketPath } from '../src/awm-cli/commands'
import { Mailbox } from '../src/awm-cli/mailbox'
import { Collaboration } from '../src/awm-cli/server'

function session (id: number, root = '/project', host = '') {
    const terminal = {
        profile: { type: 'local', options: { env: { ARW_WORKSPACE_ROOT: root, ARW_WORKSPACE_KIND: host ? 'remote' : 'local', ARW_WORKSPACE_HOST: host } } },
        destroyed$: new Subject<void>(),
    }
    return { id, terminal, agent: 'Pi', workspace: root, location: root, state: 'idle' as const }
}

test('AWM command parsing rejects unsafe text and keeps arguments bounded', () => {
    assert.deepEqual(parse(['list']), { action: 'list' })
    assert.deepEqual(parse(['send', '2', 'hello', 'world']), { action: 'send', id: 2, text: 'hello world' })
    assert.deepEqual(parse(['wait']), { action: 'wait', seconds: 30 })
    assert.deepEqual(parse(['inbox', '--read']), { action: 'inbox', read: true })
    assert.deepEqual(parse(['broadcast', 'hello', 'all']), { action: 'broadcast', text: 'hello all' })
    assert.deepEqual(parse(['open', 'codex']), { action: 'open', agent: 'codex' })
    assert.deepEqual(parse(['close', '2']), { action: 'close', id: 2 })
    assert.deepEqual(parse(['task', 'create', '--to', '2', 'fix', 'it']), { action: 'task-create', to: 2, text: 'fix it' })
    assert.deepEqual(parse(['task', 'list']), { action: 'task-list' })
    assert.deepEqual(parse(['task', 'done', '1']), { action: 'task-done', id: 1 })
    assert.deepEqual(parse(['team', 'create', 'core']), { action: 'team-create', name: 'core' })
    assert.deepEqual(parse(['team', 'add', 'core', '1', '2']), { action: 'team-add', name: 'core', ids: [1, 2] })
    assert.deepEqual(parse(['team', 'list']), { action: 'team-list' })
    for (const args of [['send', '0', 'x'], ['send', '2', ''], ['send', '2', 'x\x1b[2J'], ['broadcast', ''], ['wait', '301'], ['focus', 'x'], ['task', 'create', '--to', '2', ''], ['team', 'create', ''], ['unknown']]) {
        assert.throws(() => parse(args))
    }
    assert.throws(() => socketPath('../bad'))
    assert.match(socketPath('a'.repeat(32)), /awm-/)
})

test('AWM mailbox is scoped to the current workspace and never writes to a terminal', async () => {
    const first = session(1), second = session(2), other = session(3, '/other')
    const sessions = [first, second, other] as any[]
    let focused: unknown
    const mailbox = new Mailbox(sessions, item => { focused = item })
    assert.deepEqual(mailbox.run(first as any, ['list']), [
        { id: 1, name: 'Pi', state: 'idle', self: true },
        { id: 2, name: 'Pi', state: 'idle', self: false },
    ])
    assert.throws(() => mailbox.run(first as any, ['send', '3', 'hello']), /No such session/)
    assert.deepEqual(mailbox.run(first as any, ['send', '2', 'hello']), { id: 1, to: 2 })
    assert.deepEqual(mailbox.run(second as any, ['inbox']), [
        { id: 1, from: 1, name: 'Pi', time: (mailbox.run(second as any, ['inbox']) as any[])[0].time, text: 'hello', read: false, replyTo: undefined },
    ])
    assert.deepEqual(mailbox.run(second as any, ['reply', '1', 'done']), { id: 2, to: 1 })
    assert.equal((mailbox.run(first as any, ['inbox']) as any[])[0].text, 'done')
    mailbox.run(first as any, ['inbox', '--read'])
    assert.equal((mailbox.run(first as any, ['inbox']) as any[])[0].read, true)
    mailbox.run(first as any, ['focus', '2'])
    assert.equal(focused, second)
    assert.throws(() => mailbox.run(first as any, ['send', '1', 'self']), /different session/)
    assert.throws(() => mailbox.run(first as any, ['reply', '99', 'missing']), /Unknown inbox/)
    assert.deepEqual(mailbox.run(first as any, ['broadcast', 'all']), { sent: [{ id: 3, to: 2 }] })
    assert.equal((mailbox.run(second as any, ['inbox']) as any[]).at(-1).text, 'all')
    let opened: unknown, closed: unknown
    const managed = new Mailbox(sessions, () => {}, async (item, agent) => { opened = [item, agent] }, async item => { closed = item })
    assert.deepEqual(await managed.run(first as any, ['open', 'codex']), { opened: true, agent: 'codex' })
    assert.deepEqual(opened, [first, 'codex'])
    assert.deepEqual(await managed.run(first as any, ['close', '2']), { closed: 2 })
    assert.equal(closed, second)
    assert.throws(() => managed.run(first as any, ['close', '1']), /different session/)
    assert.deepEqual(managed.run(first as any, ['task', 'create', '--to', '2', 'fix', 'it']), {
        id: 1, workspace: JSON.stringify(['local', '/project', '', '', '']), from: 1, to: 2, text: 'fix it', status: 'open', time: (managed.run(first as any, ['task', 'list']) as any[])[0].time,
    })
    assert.equal((managed.run(second as any, ['inbox']) as any[]).at(-1).text, 'task #1: fix it')
    assert.equal((managed.run(second as any, ['task', 'done', '1']) as any).status, 'done')
    assert.equal((managed.run(first as any, ['inbox']) as any[]).at(-1).text, 'task #1 done')
    assert.deepEqual(managed.run(first as any, ['team', 'create', 'core']), { name: 'core', members: [] })
    assert.deepEqual(managed.run(first as any, ['team', 'add', 'core', '1', '2']), { name: 'core', members: [1, 2] })
    assert.deepEqual(managed.run(first as any, ['team', 'list']), [{ name: 'core', members: [1, 2] }])
    assert.throws(() => managed.run(first as any, ['team', 'add', 'core', '3']), /No such session/)
})

test('AWM rejects failed pane operations and avoids partial delivery when a peer is full', async () => {
    const a:any=session(1), b:any=session(2), c:any=session(3)
    const fail=async()=>{throw Error('Cancelled')}
    const box=new Mailbox([a,b,c],()=>{},fail,fail)
    await assert.rejects(box.run(a,['open']) as Promise<unknown>,/Cancelled/)
    await assert.rejects(box.run(a,['close','2']) as Promise<unknown>,/Cancelled/)
    for(let i=0;i<50;i++)box.run(a,['send','3','message'])
    assert.throws(()=>box.run(a,['broadcast','hello']),/Inbox full/)
    assert.throws(()=>box.run(a,['task','create','3','hello']),/Inbox full/)
    assert.deepEqual(box.run(b,['inbox']),[])
    assert.deepEqual(box.run(a,['task','list']),[])
    box.run(a,['team','create','core'])
    assert.throws(()=>box.run(a,['team','add','core','2','4']),/No such session/)
    assert.deepEqual(box.run(a,['team','list']),[{name:'core',members:[]}])
})

test('simulated SSH panes delegate and review without involving another host at the same path', () => {
    const peers: any[] = ['a.example', 'a.example', 'a.example', 'b.example'].map((host, i) => session(i + 1, '/project', host))
    const box = new Mailbox(peers, () => {})
    const run = (id: number, ...args: string[]) => box.run(peers[id - 1], args) as any
    assert.throws(() => run(1, 'run', '--author', '4', 'check'), /eligible/)
    run(1, 'run', '--author', '2', '--review', 'check')
    assert.throws(() => run(4, 'claim', '1'), /leader/)
    assert.equal(run(2, 'claim', '1').stage, 'execute')
    run(2, 'finish', '1', 'done', 'checked')
    assert.equal(run(3, 'claim', '1').stage, 'review')
    run(3, 'finish', '2', 'done', 'approved')
    assert.deepEqual(run(1, 'collect', '1').results.map((step: any) => step.result), ['checked', 'approved'])
})

test('automatic work is scoped, pulled once when idle, and reviewed by a different peer', () => {
    const sessions:any[]=[session(1),session(2),session(3),session(4,'/elsewhere')]
    const box=new Mailbox(sessions,()=>{})
    const run=(id:number,...args:string[])=>box.run(sessions[id-1],args) as any
    assert.throws(()=>run(1,'run','--author','4','x'),/eligible/)
    assert.throws(()=>run(1,'run','--team','none','x'),/Unknown team/)
    assert.throws(()=>run(1,'run','--review','--review','x'),/option/)
    run(1,'send','2','ordinary message')
    assert.equal(run(2,'claim','1'),null)
    run(1,'run','--author','2','--review','fix')
    assert.throws(()=>run(4,'claim','1'),/leader/)
    assert.throws(()=>run(4,'collect','1'),/Unknown job/)
    assert.equal(run(3,'claim','1'),null)
    sessions[1].state='working'
    assert.equal(run(2,'claim','1'),null)
    sessions[1].state='idle'
    const first=run(2,'claim','1')
    assert.equal(first.stage,'execute')
    assert.equal(run(2,'claim','1'),null)
    assert.throws(()=>run(3,'finish','1','done','spoof'),/inactive/)
    assert.throws(()=>run(2,'finish','1','retry','wrong role'),/reviewers/)
    run(2,'finish','1','done','patch')
    assert.equal(run(2,'claim','1'),null)
    assert.equal(run(3,'claim','1').stage,'review')
    run(3,'finish','2','retry','missing test')
    assert.equal(run(3,'claim','1'),null)
    assert.equal(run(2,'claim','1').history[1].result,'missing test')
    run(2,'finish','3','done','added test')
    assert.equal(run(3,'claim','1').stage,'verify')
    run(3,'finish','4','retry','still broken')
    const result=run(1,'collect','1')
    assert.equal(result.status,'failed')
    assert.deepEqual(result.results.map((step:any)=>step.stage),['execute','review','fix','verify'])
    assert.equal(run(2,'claim','1'),null)
    assert.equal(run(2,'inbox')[0].read,false)
})

test('parallel work collects every result, rejects stale completions and never replays disconnected work',()=>{
    const peers:any[]=[session(1),session(2),session(3)]
    const box=new Mailbox(peers,()=>{})
    const run=(id:number,...args:string[])=>box.run(peers[id-1],args) as any
    run(1,'team','create','core');run(1,'team','add','core','2','3')
    run(1,'parallel','core','check')
    run(2,'claim','1');run(3,'claim','1')
    run(2,'finish','1','fail','no')
    assert.equal(run(1,'collect','1').status,'pending')
    run(3,'finish','2','done','yes')
    const result=run(1,'collect','1')
    assert.equal(result.status,'failed')
    assert.deepEqual(result.results.map((step:any)=>step.result),['no','yes'])
    run(1,'run','cancel me');run(2,'claim','1')
    assert.equal(run(1,'cancel','2').status,'cancelled')
    assert.throws(()=>run(2,'finish','3','done','late'),/inactive/)
    run(1,'run','next');run(2,'claim','1');box.detach(peers[1])
    assert.equal(run(1,'collect','3').status,'failed')
    assert.equal(run(3,'claim','1'),null)
})

test('cross-workspace consent is pairwise, revocable and never grants implicit or pane operations',async()=>{
    const a:any=session(1),b:any=session(2,'/other'),c:any=session(3,'/other')
    let allow=false
    const box=new Mailbox([a,b,c],()=>assert.fail(),undefined,undefined,async()=>allow)
    const run=(item:any,...args:string[])=>box.run(item,args) as any
    await assert.rejects(run(a,'link','2'),/denied/)
    assert.throws(()=>run(a,'send','2','no'),/No such session/)
    allow=true
    await run(a,'link','2')
    assert.deepEqual(run(b,'links').map((p:any)=>p.id),[1])
    assert.deepEqual(run(a,'list').map((p:any)=>p.id),[1])
    assert.deepEqual(run(a,'broadcast','private'),{sent:[]})
    assert.throws(()=>run(a,'run','implicit'),/Not enough/)
    assert.throws(()=>run(a,'send','3','no'),/No such session/)
    for(const action of ['close','focus'])assert.throws(()=>run(a,action,'2'),/No such session/)
    assert.deepEqual(run(a,'send','2','hello'),{id:1,to:2})
    assert.deepEqual(run(b,'reply','1','world'),{id:2,to:1})
    run(a,'run','--author','2','work')
    assert.equal(run(b,'claim','1').text,'work')
    run(b,'unlink','1')
    assert.equal(run(a,'collect','1').status,'cancelled')
    assert.throws(()=>run(b,'finish','1','done','late'),/inactive/)
    assert.throws(()=>run(b,'reply','1','again'),/No such session/)
    await run(b,'link','1');box.detach(b)
    assert.deepEqual(run(a,'links'),[])
})

test('AWM IPC authenticates each pane and returns JSON without terminal injection', async () => {
    const first = session(1), second = session(2)
    const collaboration = new Collaboration(() => {})
    collaboration.attach(first as any)
    collaboration.attach(second as any)
    const env = first.terminal.profile.options.env as Record<string, string>
    assert.ok(env.AWM_WINDOW && env.AWM_TOKEN)
    assert.notEqual(env.AWM_TOKEN, (second.terminal.profile.options.env as Record<string, string>).AWM_TOKEN)
    const request = (token: string, args: string[]) => new Promise<any>((resolve, reject) => {
        const socket = connect(socketPath(env.AWM_WINDOW), () => socket.write(JSON.stringify({ token, args }) + '\n'))
        let data = ''
        socket.setEncoding('utf8').on('data', chunk => { data += chunk }).on('end', () => resolve(JSON.parse(data))).on('error', reject)
    })
    assert.deepEqual((await request(env.AWM_TOKEN, ['send', '2', 'hello'])).result, { id: 1, to: 2 })
    assert.equal((await request('bad', ['list'])).error, 'Invalid AWM session')
    assert.equal((await request(env.AWM_TOKEN, ['send', '2', 'x\x1b[2J'])).error.includes('terminal controls'), true)
    collaboration.dispose()
    await assert.rejects(request(env.AWM_TOKEN, ['list']))
    first.terminal.destroyed$.next()
    second.terminal.destroyed$.next()
})

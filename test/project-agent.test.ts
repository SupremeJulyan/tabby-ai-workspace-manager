import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProjectStore } from '../src/arw-tree/project.store'
import { localWorkspace } from '../src/arw-tree/workspace'

test('selected AI is persisted with its workspace project',async t=>{
    const root=await mkdtemp(join(tmpdir(),'arw-project-agent-'))
    t.after(()=>rm(root,{recursive:true,force:true}))
    const config={store:{omw:{}},saves:0,async save(){this.saves++}}
    const store=new ProjectStore(config as any)
    const workspace=localWorkspace(root)
    const project=await store.add(workspace,root)
    assert.ok(project)
    await store.setAgent(workspace,project.id,'codex-config')
    assert.equal(config.saves,2)
    assert.equal(store.list(workspace)[0].agentId,'codex-config')
    assert.equal(new ProjectStore(config as any).list(workspace)[0].agentId,'codex-config')
})

test('ensure saves a login directory once and reuses the saved workspace',async t=>{
    const root=await mkdtemp(join(tmpdir(),'arw-project-ensure-'))
    t.after(()=>rm(root,{recursive:true,force:true}))
    const config={store:{omw:{}},saves:0,async save(){this.saves++}}
    const store=new ProjectStore(config as any)
    const workspace=localWorkspace(root)
    let changes=0
    store.changed.subscribe(()=>changes++)
    const project=await store.ensure(workspace,root)
    assert.ok(project)
    assert.equal(project.root,root)
    assert.equal(store.list(workspace).length,1)
    assert.equal(changes,1)
    const again=await store.ensure(workspace,root)
    assert.equal(again?.id,project.id)
    assert.equal(store.list(workspace).length,1)
    assert.equal(config.saves,1)
    assert.equal(changes,1)
})

test('sidebar sees forwarding start and cancellation when SSH closes during startup',async t=>{
    const root=await mkdtemp(join(tmpdir(),'arw-start-cancel-'))
    const store=new ProjectStore({store:{omw:{}}} as any,join(root,'workspaces.json'))
    t.after(async()=>{await store.ngOnDestroy();await rm(root,{recursive:true,force:true})})
    const workspace={...localWorkspace(root),kind:'remote' as const,host:'fixture'}
    const project={id:'pending',name:'pending',root}
    let refs=0
    const remote={open:true,ssh:{},profile:{options:{host:'fixture'}},
        ref(){refs++},unref(){refs--},willDestroy$:{subscribe:()=>({unsubscribe(){}})}} as any
    const phases:string[]=[]
    store.changed.subscribe(()=>phases.push(store.sessionPhase(remote)))
    const pending=store.openTransient(project,workspace,remote)
    remote.open=false
    await pending
    assert.equal(refs,0)
    assert.deepEqual(phases,['starting','saved'])
    assert.equal(store.state(project.id).phase,'saved')
})

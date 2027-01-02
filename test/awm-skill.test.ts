import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { manageAwmSkill } from '../src/awm-cli/skill-install'
import { withAwmGuide } from '../src/arw-ai-cli/shell'
import { Mailbox } from '../src/awm-cli/mailbox'

test('AWM skill install updates owned copies only and preserves edited or foreign files',async t=>{
    const home=await mkdtemp(join(tmpdir(),'awm-skill-'))
    t.after(()=>rm(home,{recursive:true,force:true}))
    const source=join(home,'dist','arw.cjs'),dir=join(home,'dist','skills','awm-cli')
    const target=join(home,'.agents','skills','awm-cli','SKILL.md')
    await mkdir(dir,{recursive:true})
    await writeFile(join(dir,'SKILL.md'),'first')
    await manageAwmSkill(source,home)
    assert.equal(await readFile(target,'utf8'),'first')
    await writeFile(join(dir,'SKILL.md'),'second')
    await manageAwmSkill(source,home)
    assert.equal(await readFile(target,'utf8'),'second')
    await manageAwmSkill(source,home,true)
    await assert.rejects(readFile(target),{code:'ENOENT'})
    await manageAwmSkill(source,home)
    await writeFile(target,'custom')
    await manageAwmSkill(source,home)
    await manageAwmSkill(source,home,true)
    assert.equal(await readFile(target,'utf8'),'custom')
})

test('Pi launched by awm gets one worker extension instead of leader instructions',()=>{
    const args=['pi','--model','deepseek'],base={ARW_AGENT_COMMAND:'pi',ARW_WORKSPACE_ROOT:'/work'}
    assert.deepEqual(withAwmGuide(args,base),args)
    assert.deepEqual(withAwmGuide(args,{...base,AWM_LEADER_ID:'3'}),args)
    const env={...base,AWM_WINDOW:'window',AWM_TOKEN:'token'}
    const child={...env,AWM_LEADER_ID:'3'}
    assert.match(withAwmGuide(args,env).at(-1)!,/awm workers/)
    assert.deepEqual(withAwmGuide([...args,'-ns'],env),[...args,'-ns'])
    const worker=withAwmGuide(args,child)
    assert.match(worker.at(-1)!,/awm-pi-worker\.mjs$/)
    assert.deepEqual(withAwmGuide(worker,child),worker)
    assert.deepEqual(args,['pi','--model','deepseek'])
})

test('only a polling worker is discoverable by its launching peer, not other chats',async()=>{
    const sessions=[1,2,3].map(id=>({id,agent:'Pi',state:'idle',terminal:{profile:{options:{env:{ARW_WORKSPACE_ROOT:'/work',AWM_LEADER_ID:id===2?'1':''}}}}})) as any[]
    const box=new Mailbox(sessions,()=>{},async()=>2,undefined,undefined,()=>['DeepSeek'])
    const run=(id:number,...args:string[])=>box.run(sessions[id-1],args)
    assert.deepEqual(run(1,'agents'),['DeepSeek'])
    assert.deepEqual(await run(1,'open','DeepSeek'),{opened:true,id:2,agent:'DeepSeek'})
    assert.equal(run(3,'leader'),null)
    assert.equal((run(2,'leader') as any).id,1)
    assert.throws(()=>run(2,'open','DeepSeek'),/recursively/)
    assert.throws(()=>run(2,'claim','3','pi'),/bound/)
    assert.deepEqual(run(1,'workers'),[])
    run(2,'claim','1','pi')
    assert.deepEqual(run(1,'workers'),[{id:2,name:'Pi',adapter:'pi',analysisOnly:false}])
    assert.deepEqual(run(3,'workers'),[])
    run(2,'unready')
    assert.deepEqual(run(1,'workers'),[])
    run(1,'run','--author','2','test')
    assert.equal((run(2,'claim','1','pi') as any).text,'test')
    assert.deepEqual(run(1,'workers'),[])
})

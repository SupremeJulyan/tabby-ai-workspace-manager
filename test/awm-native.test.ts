import assert from 'node:assert/strict'
import test from 'node:test'
import { join,resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp,rm,writeFile } from 'node:fs/promises'
import { executeNative,nativeCommand,nativeResult } from '../src/awm-cli/native-adapters'

test('dedicated workers accept only the configured agent entry and fixed arguments',()=>{
    for(const name of ['codex','claude','copilot','gemini','opencode']){
        const file=resolve(name+(process.platform==='win32'?'.exe':''))
        const command=nativeCommand(name,file)
        assert.equal(command.program,file)
        assert.doesNotMatch(command.args.join(' '),/--yolo|--auto\b|--allow-all-tools|bypass/)
        assert.throws(()=>nativeCommand(name,resolve(name+'.cmd')))
        assert.throws(()=>nativeCommand(name,'./'+name))
    }
    assert.throws(()=>nativeCommand('shell',resolve('shell')))
    assert.throws(()=>nativeCommand('codex',resolve('other.js')))
})

test('native worker extracts only public summaries and fails closed on invalid output',()=>{
    const expected={outcome:'done',text:'42'}
    assert.deepEqual(nativeResult('gemini',JSON.stringify({response:'AWM_DONE: 42',stats:{tokens:12}})),expected)
    assert.deepEqual(nativeResult('opencode','{"type":"reasoning","part":{"text":"private"}}\n{"type":"text","part":{"text":"AWM_DONE: 42"}}'),expected)
    for(const agent of ['codex','claude','copilot'] as const){
        assert.deepEqual(nativeResult(agent,'AWM_DONE: 42\n'),expected)
        for(const text of ['unmarked','AWM_DONE: \x1b[2J','AWM_DONE: '+'字'.repeat(2000)])assert.throws(()=>nativeResult(agent,text))
    }
})

test('native worker sends untrusted task data through stdin without forwarding Tabby credentials',async t=>{
    const dir=await mkdtemp(join(tmpdir(),'awm-worker-'))
    t.after(()=>rm(dir,{recursive:true,force:true}))
    const file=join(dir,'gemini.js')
    await writeFile(file,`let data='';process.stdin.on('data',b=>data+=b).on('end',()=>{
        if(process.env.AWM_TOKEN||process.env.ARW_CONFIG||process.argv.includes(data.trim()))process.exit(2)
        console.log(JSON.stringify({response:'AWM_DONE: '+data.trim()}))
    })`)
    const previous=[process.env.AWM_TOKEN,process.env.ARW_CONFIG]
    t.after(()=>['AWM_TOKEN','ARW_CONFIG'].forEach((key,i)=>{if(previous[i]===undefined)delete process.env[key];else process.env[key]=previous[i]}))
    process.env.AWM_TOKEN='private';process.env.ARW_CONFIG='private'
    const text='$(echo hello) & %PATH% "test"'
    assert.deepEqual(await executeNative(nativeCommand('gemini',file),text,new AbortController().signal),{outcome:'done',text})
})

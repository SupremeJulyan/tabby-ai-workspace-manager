import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import test from 'node:test'
import worker from '../dist/awm-pi-worker.mjs'

test('Pi worker requires consent, avoids drafts, and forwards only explicitly marked settled results',async t=>{
    const id=randomBytes(16).toString('hex')
    const path=process.platform==='win32'?`\\\\.\\pipe\\awm-${id}`:`/tmp/awm-${id}.sock`
    const calls=[],turns=[],listeners={},commands={}
    const server=createServer(socket=>{
        let data=''
        socket.on('data',chunk=>{
            data+=chunk
            if(!data.includes('\n'))return
            const {args}=JSON.parse(data)
            calls.push(args)
            const result=['status','leader'].includes(args[0])?{id:1,name:'Leader',self:false}:
                args[0]==='claim'?{job:7,assignment:42,text:'Check',stage:'execute',history:[]}:{status:'done'}
            socket.end(JSON.stringify({result}))
        })
    })
    await new Promise(resolve=>server.listen(path,resolve))
    t.after(()=>server.close())
    process.env.AWM_WINDOW=id;process.env.AWM_TOKEN='fixture'
    let poll,allow=false,draft='draft'
    t.mock.method(globalThis,'setInterval',fn=>{poll=fn;return {unref(){}}})
    const ctx={hasUI:true,isIdle:()=>true,hasPendingMessages:()=>false,
        ui:{confirm:async()=>allow,notify(){},getEditorText:()=>draft},
        sessionManager:{getBranch:()=>[{type:'custom_message',customType:'awm-assignment',details:{assignment:42}},
            {type:'message',message:{role:'assistant',stopReason:'stop',content:[{type:'thinking',text:'not public'},{type:'text',text:'AWM_DONE: passed'}]}}]}}
    worker({on:(name,fn)=>listeners[name]=fn,registerCommand:(name,cmd)=>commands[name]=cmd,
        sendMessage:(message,options)=>turns.push({message,options})})
    const command=commands['awm-worker'].handler
    await command('1',ctx)
    assert.equal(poll,undefined)
    allow=true;await command('1',ctx);await poll()
    assert.equal(calls.length,2)
    draft='';await poll();await poll()
    assert.equal(turns.length,1)
    assert.equal(turns[0].options.triggerTurn,true)
    assert.deepEqual(calls.at(-1),['claim','1','pi'])
    await listeners.agent_settled({aborted:false},ctx)
    assert.deepEqual(calls.at(-1),['finish','42','done','passed'])
    await command('off',ctx);await poll()
    assert.equal(calls.length,4)
    // A new extension instance launched by awm open starts without terminal input.
    allow=false
    process.env.AWM_LEADER_ID='1'
    t.after(()=>{delete process.env.AWM_LEADER_ID})
    worker({on:(name,fn)=>listeners[name]=fn,registerCommand(){},
        sendMessage:(message,options)=>turns.push({message,options})})
    await listeners.session_start({},ctx)
    await poll()
    assert.equal(turns.length,2)
    assert.deepEqual(calls.at(-1),['claim','1','pi'])
})

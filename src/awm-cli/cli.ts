#!/usr/bin/env node
import { connect } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { help, maxMessageBytes, parse, socketPath } from './commands'

declare const ARW_CLI_VERSION:string

function request(path:string,token:string,args:string[]):Promise<unknown>{
    return new Promise((resolve,reject)=>{
        const socket=connect(path,()=>socket.write(JSON.stringify({token,args})+'\n'))
        socket.setTimeout(['open','close'].includes(args[0])?30000:5000,()=>socket.destroy(Error('AWM timed out')))
        let data=''
        socket.setEncoding('utf8').on('data',chunk=>{
            data+=chunk
            if(data.length>1024*1024)socket.destroy(Error('Oversized AWM response'))
        }).on('error',()=>reject(Error('Cannot reach Tabby. Reopen this AI pane.'))).on('end',()=>{
            try{
                const reply=JSON.parse(data)
                if(reply.error)reject(Error(reply.error))
                else resolve(reply.result)
            }catch{reject(Error('Invalid AWM response'))}
        })
    })
}

async function main(args:string[]):Promise<void>{
    if(!args.length||['help','--help','-h'].includes(args[0]))return console.log(help)
    if(['--version','-v'].includes(args[0]))return console.log('awm '+ARW_CLI_VERSION)
    const {AWM_WINDOW,AWM_TOKEN}=process.env
    if(!AWM_WINDOW||!AWM_TOKEN)throw Error('Run awm inside a Tabby AI pane')
    const path=socketPath(AWM_WINDOW)
    if(['send','reply'].includes(args[0])&&args.length===3&&args[2]==='-'){
        args[2]=''
        for await(const chunk of process.stdin.setEncoding('utf8')){
            args[2]+=chunk
            if(Buffer.byteLength(args[2])>maxMessageBytes)throw Error('Message too long')
        }
    }
    const command=parse(args)
    const until=Date.now()+(command.action==='wait'?command.seconds*1000:0)
    for(;;){
        const result=await request(path,AWM_TOKEN,args)
        if(command.action!=='wait'||!Array.isArray(result)||result.length||Date.now()>=until)return console.log(JSON.stringify(result))
        await sleep(Math.min(750,until-Date.now()))
    }
}
main(process.argv.slice(2)).catch(error=>{console.error('awm:',error.message);process.exitCode=1})

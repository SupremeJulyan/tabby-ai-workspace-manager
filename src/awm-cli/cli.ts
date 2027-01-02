#!/usr/bin/env node
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { help, maxMessageBytes, parse } from './commands'
import { request } from './client'

declare const ARW_CLI_VERSION:string

async function main(args:string[]):Promise<void>{
    if(!args.length||['help','--help','-h'].includes(args[0]))return console.log(help)
    if(['--version','-v'].includes(args[0]))return console.log('awm '+ARW_CLI_VERSION)
    if(args[0]==='guide'&&args.length===1)return console.log(await readFile(join(__dirname,'skills','awm-cli','SKILL.md'),'utf8'))
    if(args[0]==='worker-path'&&args.length===2&&args[1]==='native')return console.log(join(__dirname,'awm-native-worker.cjs'))
    if(args[0]==='worker-path'&&args.length===1)return console.log(join(__dirname,'awm-pi-worker.mjs'))
    const command=parse(args)
    if('text' in command&&command.text==='-'){
        let text=''
        for await(const chunk of process.stdin.setEncoding('utf8')){
            text+=chunk
            if(Buffer.byteLength(text)>maxMessageBytes)throw Error('Message too long')
        }
        args[args.length-1]=text
        parse(args)
    }
    const until=Date.now()+('seconds' in command?command.seconds*1000:0)
    for(;;){
        const result=await request(args)
        const pending=command.action==='wait'?Array.isArray(result)&&!result.length:
            command.action==='collect'&&(result as {status:string}).status==='pending'
        if(!pending||Date.now()>=until)return console.log(JSON.stringify(result))
        await sleep(Math.min(750,until-Date.now()))
    }
}
main(process.argv.slice(2)).catch(error=>{console.error('awm:',error.message);process.exitCode=1})

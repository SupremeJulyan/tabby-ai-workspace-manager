import { basename, isAbsolute } from 'node:path'
import { spawn } from 'node:child_process'

// A separate, explicitly configured worker pane. The IPC protocol never accepts
// executables, switches, cwd or environment from a job or another session.
const adapters={
    codex:['exec','--sandbox','read-only','--ephemeral','--skip-git-repo-check','--color','never','-'],
    claude:['-p','--output-format','text','--no-session-persistence','--tools','Read,Grep,Glob','--permission-mode','dontAsk'],
    gemini:['--approval-mode','plan','-o','json','-p','Process the assignment provided on stdin.'],
    copilot:['--no-ask-user','--no-custom-instructions','--available-tools','view','grep','glob','--stream','off','-s'],
    opencode:['run','--agent','plan','--format','json'],
}
export type NativeAgent=keyof typeof adapters
export function nativeCommand(name:string,file:string){
    if(!Object.hasOwn(adapters,name)||!isAbsolute(file))throw Error('Expected a supported agent and an absolute executable path')
    const agent=name as NativeAgent
    const base=basename(file).toLowerCase()
    const js=base===agent+'.js'||base===agent+'.cjs'||base===agent+'.mjs'
    if(!js&&base!==(process.platform==='win32'?agent+'.exe':agent))throw Error('Use the native executable or Node entry, not a shell shim')
    return {agent,program:js?process.execPath:file,args:[...(js?[file]:[]),...adapters[agent]]}
}

export function nativeResult(agent:NativeAgent,stdout:string){
    let text=stdout
    if(agent==='gemini'){
        const payload=JSON.parse(stdout)
        if(payload.error||typeof payload.response!=='string')throw Error('Missing Gemini result')
        text=payload.response
    }else if(agent==='opencode'){
        const events=stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line))
        if(events.some(event=>event.type==='error'))throw Error('OpenCode failed')
        text=events.filter(event=>event.type==='text').at(-1)?.part?.text??''
    }
    const match=/^AWM_(DONE|RETRY|FAIL):\s*([\s\S]+)$/.exec(text.trim())
    if(!match||!match[2].trim()||Buffer.byteLength(match[2])>4096||/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(match[2].replace(/\r\n/g,'\n')))throw Error('No valid public result')
    return {outcome:match[1].toLowerCase(),text:match[2].replace(/\r\n/g,'\n')}
}

export function executeNative(command:ReturnType<typeof nativeCommand>,prompt:string,signal:AbortSignal){
    const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^(AWM_|ARW_)/i.test(key)))
    if(command.agent==='opencode')env.OPENCODE_PERMISSION=JSON.stringify({'*':'deny',read:'allow',glob:'allow',grep:'allow',external_directory:'deny'})
    return new Promise<ReturnType<typeof nativeResult>>((resolve,reject)=>{
        const child=spawn(command.program,command.args,{env,shell:false,windowsHide:true,signal,timeout:300000,stdio:['pipe','pipe','ignore']})
        let output='',oversized=false
        child.on('error',reject)
        child.stdin.on('error',()=>{}).end(prompt+'\n')
        child.stdout.setEncoding('utf8').on('data',chunk=>{
            if(oversized)return
            output+=chunk
            if(output.length>1024*1024){oversized=true;child.kill()}
        })
        child.on('close',code=>{
            if(code!==0||oversized)return reject(Error('Agent failed or exceeded output limit'))
            try{resolve(nativeResult(command.agent,output))}catch(error){reject(error)}
        })
    })
}

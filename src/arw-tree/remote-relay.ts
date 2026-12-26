import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { sftpCopy, type StartTransfer } from '../adapters/sftp-copy'
import type { SSHSession } from '../adapters/ssh-compat'
import { RemotePathGuard } from '../security/remote-path'
import { transfer } from '../arw-cli/transfers'
import type { Workspace } from './workspace'

const memoryLimit=2*1024*1024

function endpoint(workspace:Workspace,session:SSHSession,signal:AbortSignal,progress?:StartTransfer){
    const guard=new RemotePathGuard(workspace.root,(command,signal)=>workspace.run(command,signal))
    const copy=sftpCopy(()=>session.openSFTP(),guard,progress)
    return async(args:Record<string,unknown>)=>await copy(args,args.action==='cancel'?new AbortController().signal:signal) as Record<string,unknown>
}

/** Finish reading each file before publishing it through the destination's exclusive SFTP upload. */
export async function relayRemoteItem(source:Workspace,from:SSHSession,path:string,target:Workspace,to:SSHSession,destination:string,signal?:AbortSignal,progress?:StartTransfer):Promise<void>{
    const controller=new AbortController()
    const active=signal?AbortSignal.any([signal,controller.signal]):controller.signal
    const sessions=[...new Set([from,to])]
    const subscriptions=sessions.map(session=>{
        session.ref()
        return session.willDestroy$.subscribe(()=>controller.abort())
    })
    const read=endpoint(source,from,active,progress),write=endpoint(target,to,active,progress)
    let staging:string|undefined
    async function visit(input:string,output:string):Promise<void>{
        active.throwIfAborted()
        const info=await read({action:'stat',path:input})
        if(!info.exists)throw new Error('Copy source does not exist')
        if((await write({action:'stat',path:output})).exists)throw new Error('Copy target already exists')
        if(info.directory){
            const entries=await source.list(input,active)
            await write({action:'mkdir',path:output})
            for(const {name,symlink} of entries){
                if(symlink||!name||name==='.'||name==='..'||posix.basename(name)!==name||name.includes('\0'))throw new Error('Unexpected link or invalid name')
                await visit(posix.join(input,name),posix.join(output,name))
            }
            return
        }
        if(typeof info.size!=='number'||info.size>=memoryLimit){
            staging??=await mkdtemp(join(tmpdir(),'arw-relay-'))
            const local=join(staging,randomUUID())
            await transfer('download',{source:input,target:local},(_,args)=>read(args))
            await transfer('upload',{source:local,target:output},(_,args)=>write(args))
            void rm(local).catch(()=>{})
            return
        }
        const chunks:Buffer[]=[]
        let size=0
        const reader=await read({action:'open-read',path:input})
        try{
            for(;;){
                const chunk=await read({action:'read',transferId:reader.transferId})
                if(chunk.eof)break
                const bytes=Buffer.from(String(chunk.data),'base64')
                size+=bytes.length
                if(!bytes.length||size>info.size)throw new Error('Copy source changed during download')
                chunks.push(bytes)
            }
        }catch(error){
            await read({action:'cancel',transferId:reader.transferId}).catch(()=>{})
            throw error
        }
        if(size!==info.size)throw new Error('Incomplete copy source')
        const {transferId}=await write({action:'open-write',path:output,size})
        try{
            for(const chunk of chunks)for(let i=0;i<chunk.length;i+=262144){
                await write({action:'write',transferId,data:chunk.subarray(i,i+262144).toString('base64')})
            }
            await write({action:'close',transferId})
        }catch(error){
            await write({action:'cancel',transferId}).catch(()=>{})
            throw error
        }
    }
    try{await visit(path,destination)}
    finally{
        controller.abort()
        subscriptions.forEach(subscription=>subscription.unsubscribe())
        sessions.forEach(session=>session.unref())
        if(staging)void rm(staging,{recursive:true,force:true}).catch(()=>{})
    }
}

import { connect } from 'node:net'
import { socketPath } from './commands'

export function request(args:string[]):Promise<unknown>{
    const {AWM_WINDOW,AWM_TOKEN}=process.env
    if(!AWM_WINDOW||!AWM_TOKEN)throw Error('Run awm inside a Tabby AI pane')
    const path=socketPath(AWM_WINDOW)
    return new Promise((resolve,reject)=>{
        const socket=connect(path,()=>socket.write(JSON.stringify({token:AWM_TOKEN,args})+'\n'))
        socket.setTimeout(['open','close','link'].includes(args[0])?30000:5000,()=>socket.destroy(Error('AWM timed out')))
        let data=''
        socket.setEncoding('utf8').on('data',chunk=>{
            data+=chunk
            if(Buffer.byteLength(data)>1024*1024)socket.destroy(Error('Oversized AWM response'))
        }).on('error',()=>reject(Error('Cannot reach Tabby. Reopen this AI pane.'))).on('end',()=>{
            try{
                const reply=JSON.parse(data)
                if(reply.error)reject(Error(reply.error))
                else resolve(reply.result)
            }catch{reject(Error('Invalid AWM response'))}
        })
    })
}

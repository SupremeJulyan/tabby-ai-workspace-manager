import { randomBytes } from 'node:crypto'
import { createServer, type Socket } from 'node:net'
import type { AiSession } from '../arw-ai-cli/ai-sessions'
import { socketPath } from './commands'
import { Mailbox } from './mailbox'

export class Collaboration {
    private readonly windowId=randomBytes(16).toString('hex')
    private readonly clients=new Map<string,AiSession>()
    private readonly server=createServer(socket=>this.accept(socket))
    private readonly mailbox:Mailbox
    private readonly sessions:AiSession[]=[]
    private disposed=false
    constructor(focus:(item:AiSession)=>void,
        open?:(item:AiSession,agent?:string)=>Promise<number|void>,close?:(item:AiSession)=>Promise<void>,
        approve?:(from:AiSession,to:AiSession)=>Promise<boolean>,names?:()=>string[]){
        this.mailbox=new Mailbox(this.sessions,focus,open,close,approve,names)
        this.server.maxConnections=32
        this.server.on('error',error=>console.warn('AWM IPC:',error.message))
    }
    environment():Record<string,string>{
        return {AWM_WINDOW:this.windowId,AWM_TOKEN:randomBytes(32).toString('hex')}
    }
    dispose():void {
        this.disposed=true
        this.clients.clear()
        this.sessions.length=0
        if(this.server.listening)this.server.close()
    }
    attach(item:AiSession):void {
        if(this.disposed)return
        const env=item.terminal.profile.options.env
        if(this.clients.get(env.AWM_TOKEN)===item)return
        if(env.AWM_WINDOW!==this.windowId||!env.AWM_TOKEN||this.clients.has(env.AWM_TOKEN))Object.assign(env,this.environment())
        const token=env.AWM_TOKEN
        if(!this.clients.size)this.server.listen(socketPath(this.windowId)).unref()
        this.clients.set(token,item)
        this.sessions.push(item)
        item.terminal.destroyed$.subscribe(()=>{
            if(!this.clients.delete(token))return
            this.sessions.splice(this.sessions.indexOf(item),1)
            this.mailbox.detach(item)
            if(!this.clients.size)this.server.close()
        })
    }
    private accept(socket:Socket):void {
        socket.on('error',()=>socket.destroy()).setTimeout(3000,()=>socket.destroy())
        socket.setEncoding('utf8')
        let line=''
        socket.on('data',async chunk=>{
            line+=chunk
            if(Buffer.byteLength(line)>32768){socket.destroy();return}
            if(!line.includes('\n'))return
            socket.pause()
            try{
                const {token,args}=JSON.parse(line)
                const self=this.clients.get(token)
                if(!self||!Array.isArray(args)||!args.every(arg=>typeof arg==='string'))throw Error('Invalid AWM session')
                socket.setTimeout(30000)
                const response=JSON.stringify({result:await this.mailbox.run(self,args)})
                if(this.disposed)return socket.end(JSON.stringify({error:'AI collaboration disabled'}))
                socket.end(Buffer.byteLength(response)>1024*1024?JSON.stringify({error:'Response too large'}):response)
            }catch(error){socket.end(JSON.stringify({error:error instanceof SyntaxError?'Invalid request':error instanceof Error?error.message:String(error)}))}
        })
    }
}

import type { AiSession } from '../arw-ai-cli/ai-sessions'
import { paneMatchesWorkspace, paneWorkspace } from '../shared/pane-kind'
import { Jobs } from './jobs'
import { maxMessageBytes, parse } from './commands'

interface Message { id:number; from:number; name:string; time:string; text:string; read:boolean; replyTo?:number }
interface Task { id:number; workspace:string; from:number; to:number; text:string; status:'open'|'done'; time:string }

function workspaceKey(workspace:ReturnType<typeof paneWorkspace>):string {
    return JSON.stringify([workspace?.kind,workspace?.root,workspace?.host??'',workspace?.port??'',workspace?.user??''])
}

/** Keep only live pane identities. No prompt injection, terminal writes or disk history. */
export class Mailbox {
    private boxes=new WeakMap<AiSession,Message[]>()
    private tasks:Task[]=[]
    private teams=new Map<string,Map<string,Set<number>>>()
    private jobs=new Jobs()
    private nextId=1
    private nextTaskId=1
    constructor(private sessions:AiSession[], private focus:(item:AiSession)=>void,
        private open:(item:AiSession,agent?:string)=>Promise<void>=()=>{throw Error('Opening AI panes is unavailable')},
        private close:(item:AiSession)=>Promise<void>=()=>{throw Error('Closing AI panes is unavailable')}){}

    detach(item:AiSession):void {
        this.jobs.detach(item.id)
        this.boxes.delete(item)
        const key=workspaceKey(paneWorkspace(item.terminal))
        for(const members of this.teams.get(key)?.values()??[])members.delete(item.id)
        if(!this.sessions.some(peer=>peer!==item&&workspaceKey(paneWorkspace(peer.terminal))===key)){
            this.teams.delete(key)
            this.tasks=this.tasks.filter(task=>task.workspace!==key)
        }
    }

    private checkCapacity(target:AiSession):void {
        const box=this.boxes.get(target)
        if(box&&box.length>=50&&!box.some(message=>message.read))throw Error('Inbox full')
    }

    private deliver(self:AiSession,target:AiSession,text:string,replyTo?:number):number {
        const box=this.boxes.get(target)??[]
        if(box.length>=50){
            const index=box.findIndex(message=>message.read)
            if(index<0)throw Error('Inbox full')
            box.splice(index,1)
        }
        const id=this.nextId++
        box.push({id,from:self.id,name:self.agent,time:new Date().toISOString(),text,read:false,replyTo})
        this.boxes.set(target,box)
        return id
    }

    run(self:AiSession,args:string[]):unknown {
        const command=parse(args)
        const workspace=paneWorkspace(self.terminal)
        if(!workspace||!this.sessions.includes(self))throw Error('Session closed')
        const key=workspaceKey(workspace)
        const peers=this.sessions.filter(item=>item===self||paneMatchesWorkspace(item.terminal,workspace))
        const resolve=(id:number)=>{
            const item=peers.find(peer=>peer.id===id)
            if(!item)throw Error('No such session in this workspace')
            return item
        }
        const info=(item:AiSession)=>({id:item.id,name:item.agent,state:item.state,self:item===self})
        const inbox=this.boxes.get(self)??[]
        const teamMap=()=>{
            let teams=this.teams.get(key)
            if(!teams){teams=new Map();this.teams.set(key,teams)}
            return teams
        }
        const teamInfo=(name:string,members:Set<number>)=>({name,members:[...members].sort((a,b)=>a-b)})
        switch(command.action){
            case 'list':return peers.map(info)
            case 'status':return info(resolve(command.id??self.id))
            case 'focus':{
                const item=resolve(command.id)
                this.focus(item)
                return info(item)
            }
            case 'open':{
                return this.open(self,command.agent).then(()=>({opened:true,agent:command.agent??null}))
            }
            case 'close':{
                const item=resolve(command.id)
                if(item===self)throw Error('Choose a different session')
                return this.close(item).then(()=>({closed:item.id}))
            }
            case 'wait':return inbox.filter(message=>!message.read)
            case 'inbox':{
                if(command.read)for(const message of inbox)message.read=true
                return inbox
            }
            case 'send':case 'reply':{
                const parent=command.action==='reply'?inbox.find(message=>message.id===command.id):undefined
                if(command.action==='reply'&&!parent)throw Error('Unknown inbox message')
                const target=resolve(parent?.from??command.id)
                if(target===self)throw Error('Choose a different session')
                return {id:this.deliver(self,target,command.text,parent?.id),to:target.id}
            }
            case 'broadcast':{
                const targets=peers.filter(item=>item!==self)
                targets.forEach(target=>this.checkCapacity(target))
                const sent=targets.map(target=>({id:this.deliver(self,target,command.text),to:target.id}))
                return {sent}
            }
            case 'run':case 'parallel':case 'jobs':case 'collect':case 'cancel':case 'claim':case 'finish':
                return this.jobs.run(self,peers,command,'team' in command&&command.team?teamMap().get(command.team):undefined)
            case 'task-create':{
                const target=resolve(command.to)
                if(target===self)throw Error('Choose a different session')
                this.checkCapacity(target)
                if(this.tasks.filter(task=>task.workspace===key).length>=100){
                    const index=this.tasks.findIndex(task=>task.workspace===key&&task.status==='done')
                    if(index<0)throw Error('Too many open tasks')
                    this.tasks.splice(index,1)
                }
                const task:Task={id:this.nextTaskId++,workspace:key,from:self.id,to:target.id,text:command.text,status:'open',time:new Date().toISOString()}
                this.tasks.push(task)
                const notice=`task #${task.id}: ${task.text}`
                this.deliver(self,target,Buffer.byteLength(notice)>maxMessageBytes?`task #${task.id}`:notice)
                return task
            }
            case 'task-list':return this.tasks.filter(task=>task.workspace===key)
            case 'task-done':{
                const task=this.tasks.find(candidate=>candidate.id===command.id&&candidate.workspace===key)
                if(!task)throw Error('Unknown task')
                if(task.from!==self.id&&task.to!==self.id)throw Error('Task belongs to another session')
                if(task.status==='done')return task
                const other=peers.find(peer=>peer.id===(task.from===self.id?task.to:task.from))
                if(other)this.deliver(self,other,`task #${task.id} done`)
                task.status='done'
                return task
            }
            case 'team-create':{
                const teams=teamMap()
                if(teams.has(command.name))throw Error('Team already exists')
                if(teams.size>=100)throw Error('Too many teams')
                const members=new Set<number>()
                teams.set(command.name,members)
                return teamInfo(command.name,members)
            }
            case 'team-list':return [...teamMap().entries()].map(([name,members])=>teamInfo(name,members))
            case 'team-add':{
                const members=teamMap().get(command.name)
                if(!members)throw Error('Unknown team')
                for(const peer of command.ids.map(resolve))members.add(peer.id)
                return teamInfo(command.name,members)
            }
        }
    }
}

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
    // A live pane, even an idle one, is not evidence of consent to receive jobs.
    private polling=new WeakMap<AiSession,{leader:number;adapter:string;until:number}>()
    private links=new Map<AiSession,Set<AiSession>>()
    private pendingLink?:{from:AiSession;to:AiSession;cancelled:boolean}
    private nextId=1
    private nextTaskId=1
    constructor(private sessions:AiSession[], private focus:(item:AiSession)=>void,
        private open:(item:AiSession,agent?:string)=>Promise<number|void>=()=>{throw Error('Opening AI panes is unavailable')},
        private close:(item:AiSession)=>Promise<void>=()=>{throw Error('Closing AI panes is unavailable')},
        private approve:(from:AiSession,to:AiSession)=>Promise<boolean>=async()=>false,
        private names:()=>string[]=()=>[]){}

    private async link(from:AiSession,to:AiSession):Promise<{linked:number}> {
        if(this.pendingLink)throw Error('Another approval is pending')
        if(this.links.get(from)?.has(to))return {linked:to.id}
        const pending=this.pendingLink={from,to,cancelled:false}
        const deadline=Date.now()+25000
        try{
            if(!await this.approve(from,to)||pending.cancelled||Date.now()>deadline||
                !this.sessions.includes(from)||!this.sessions.includes(to))throw Error('Link denied or expired')
            for(const [a,b] of [[from,to],[to,from]]){
                const peers=this.links.get(a)??new Set<AiSession>()
                peers.add(b);this.links.set(a,peers)
            }
            return {linked:to.id}
        }finally{this.pendingLink=undefined}
    }

    detach(item:AiSession):void {
        if(this.pendingLink?.from===item||this.pendingLink?.to===item)this.pendingLink.cancelled=true
        for(const peer of this.links.get(item)??[])this.links.get(peer)?.delete(item)
        this.links.delete(item)
        this.polling.delete(item)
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
        const linked=this.sessions.filter(item=>this.links.get(self)?.has(item))
        const direct=[...peers,...linked]
        const resolve=(id:number,scope=peers)=>{
            const item=scope.find(peer=>peer.id===id)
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
        const leader=Number(self.terminal.profile.options.env.AWM_LEADER_ID)
        if(leader&&['open','link','run','parallel','task-create'].includes(command.action))throw Error('Workers cannot delegate recursively')
        switch(command.action){
            case 'leader':return leader?info(resolve(leader)):null
            case 'agents':return this.names()
            case 'list':return peers.map(info)
            case 'links':return linked.map(info)
            case 'link':{
                const target=this.sessions.find(item=>item.id===command.id)
                if(!target||peers.includes(target))throw Error('Expected a live session in another workspace')
                return this.link(self,target)
            }
            case 'unlink':{
                const pending=this.pendingLink
                if(pending&&((pending.from===self&&pending.to.id===command.id)||(pending.to===self&&pending.from.id===command.id)))pending.cancelled=true
                const target=resolve(command.id,linked)
                this.links.get(self)?.delete(target);this.links.get(target)?.delete(self)
                if(this.polling.get(target)?.leader===self.id)this.polling.delete(target)
                if(this.polling.get(self)?.leader===target.id)this.polling.delete(self)
                this.jobs.revoke(self.id,target.id)
                return {unlinked:target.id}
            }
            case 'status':return info(resolve(command.id??self.id,direct))
            case 'focus':{
                const item=resolve(command.id)
                this.focus(item)
                return info(item)
            }
            case 'open':{
                return this.open(self,command.agent).then(id=>({opened:true,agent:command.agent??null,...(id?{id}:{})}))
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
                const target=resolve(parent?.from??command.id,direct)
                if(target===self)throw Error('Choose a different session')
                return {id:this.deliver(self,target,command.text,parent?.id),to:target.id}
            }
            case 'broadcast':{
                const targets=peers.filter(item=>item!==self)
                targets.forEach(target=>this.checkCapacity(target))
                const sent=targets.map(target=>({id:this.deliver(self,target,command.text),to:target.id}))
                return {sent}
            }
            case 'workers':return peers.flatMap(peer=>{
                const offer=this.polling.get(peer)
                return offer&&offer.leader===self.id&&offer.until>Date.now()&&['idle','done'].includes(peer.state)
                    ?[{id:peer.id,name:peer.agent,adapter:offer.adapter,analysisOnly:offer.adapter!=='pi'}]:[]
            })
            case 'unready':this.polling.delete(self);return {ready:false}
            case 'claim':{
                if(leader&&leader!==command.id)throw Error('Worker is bound to its launching session')
                const assignment=this.jobs.run(self,leader?peers:direct,command)
                this.polling.delete(self)
                if(!assignment&&command.adapter&&['idle','done'].includes(self.state)){
                    this.polling.set(self,{leader:command.id,adapter:command.adapter,until:Date.now()+5000})
                }
                return assignment
            }
            case 'finish':return this.jobs.run(self,direct,command)
            case 'run':case 'parallel':case 'jobs':case 'collect':case 'cancel':{
                // A link never adds a peer to implicit scheduling, teams or broadcasts.
                const remote=command.action==='run'&&linked.find(peer=>peer.id===command.author)
                if(remote&&command.action==='run'){
                    if(command.review||command.team)throw Error('Cross-workspace jobs require a single explicit author')
                    return this.jobs.run(self,[self,remote],command)
                }
                return this.jobs.run(self,peers,command,'team' in command&&command.team?teamMap().get(command.team):undefined)
            }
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
                for(const peer of command.ids.map(id=>resolve(id)))members.add(peer.id)
                return teamInfo(command.name,members)
            }
        }
    }
}

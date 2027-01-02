import type { AiSession } from '../arw-ai-cli/ai-sessions'
import type { Command } from './commands'

type Stage='execute'|'review'|'fix'|'verify'
type Step={assignment:number; worker:number; stage:Stage; outcome:'done'|'retry'|'fail'; result:string}
type Lane={target?:number; stage:Stage; active?:{assignment:number;worker:number}; history:Step[]; finished:boolean}
type Job={id:number; owner:number; eligible:number[]; text:string; review:boolean; lanes:Lane[]; status:'pending'|'done'|'failed'|'cancelled'; reason?:string}
type JobCommand=Extract<Command,{action:'run'|'parallel'|'jobs'|'collect'|'claim'|'cancel'|'finish'}>

/** Workers pull only from a leader they explicitly select. No terminal or process access. */
export class Jobs {
    private entries:Job[]=[]
    private nextJob=1
    private nextAssignment=1

    private end(job:Job,status:Job['status'],reason?:string):void {
        job.status=status
        job.reason=reason
        for(const lane of job.lanes)delete lane.active
    }

    revoke(a:number,b:number):void {
        for(const job of this.entries){
            const peer=job.owner===a?b:job.owner===b?a:undefined
            if(peer!==undefined&&job.status==='pending'&&job.eligible.includes(peer))this.end(job,'cancelled','Link revoked')
        }
    }

    detach(id:number):void {
        this.entries=this.entries.filter(job=>job.owner!==id)
        for(const job of this.entries){
            if(job.status!=='pending'||!job.eligible.includes(id))continue
            job.eligible=job.eligible.filter(peer=>peer!==id)
            // Never replay work that could already have changed files.
            if(job.lanes.some(lane=>!lane.finished&&(lane.active?.worker===id||lane.target===id||lane.history.some(step=>step.worker===id)))||
                job.eligible.length<(job.review?2:1))this.end(job,'failed','Worker disconnected')
        }
    }

    private canClaim(lane:Lane,id:number):boolean {
        if(lane.finished||lane.active)return false
        const author=lane.history[0]?.worker
        switch(lane.stage){
            case 'execute':return lane.target===undefined||lane.target===id
            case 'review':return id!==author
            case 'fix':return id===author
            case 'verify':return id===lane.history[1]?.worker
        }
    }

    run(self:AiSession,peers:AiSession[],cmd:JobCommand,members?:Set<number>):unknown {
        const owned=this.entries.filter(job=>job.owner===self.id)
        const summary=(job:Job)=>({id:job.id,status:job.status,reason:job.reason,review:job.review,
            lanes:job.lanes.map(lane=>({target:lane.target,stage:lane.stage,worker:lane.active?.worker,finished:lane.finished}))})
        switch(cmd.action){
            case 'run':case 'parallel':{
                const review=cmd.action==='run'&&cmd.review
                if(cmd.team&&!members)throw Error('Unknown team')
                const eligible=peers.filter(p=>p!==self&&(!members||members.has(p.id))).map(p=>p.id)
                if(eligible.length<(review?2:1))throw Error('Not enough peers in this workspace or team')
                if(cmd.action==='run'&&cmd.author&&!eligible.includes(cmd.author))throw Error('Author is not an eligible peer')
                if(owned.length>=12){
                    const old=owned.find(job=>job.status!=='pending')
                    if(!old)throw Error('Too many pending jobs')
                    this.entries.splice(this.entries.indexOf(old),1)
                }
                const targets=cmd.action==='parallel'?eligible:[cmd.author]
                const job:Job={id:this.nextJob++,owner:self.id,eligible,text:cmd.text,review,status:'pending',
                    lanes:targets.map(target=>({target,stage:'execute',history:[],finished:false}))}
                this.entries.push(job)
                return summary(job)
            }
            case 'jobs':return owned.map(summary)
            case 'collect':case 'cancel':{
                const job=owned.find(entry=>entry.id===cmd.id)
                if(!job)throw Error('Unknown job')
                if(cmd.action==='cancel'&&job.status==='pending')this.end(job,'cancelled')
                return {...summary(job),text:job.text,results:job.lanes.flatMap(lane=>lane.history)}
            }
            case 'claim':{
                if(!peers.some(peer=>peer.id===cmd.id&&peer!==self))throw Error('No such leader in this workspace')
                if(!['idle','done'].includes(self.state)||this.entries.some(job=>job.lanes.some(lane=>lane.active?.worker===self.id)))return null
                for(const job of this.entries){
                    if(job.owner!==cmd.id||job.status!=='pending'||!job.eligible.includes(self.id))continue
                    const lane=job.lanes.find(candidate=>this.canClaim(candidate,self.id))
                    if(!lane)continue
                    lane.active={assignment:this.nextAssignment++,worker:self.id}
                    return {...lane.active,job:job.id,leader:job.owner,stage:lane.stage,text:job.text,history:lane.history}
                }
                return null
            }
            case 'finish':{
                for(const job of this.entries){
                    if(!peers.some(peer=>peer.id===job.owner))continue
                    const lane=job.lanes.find(l=>l.active?.assignment===cmd.id&&l.active.worker===self.id)
                    if(!lane)continue
                    const stage=lane.stage
                    if(cmd.outcome==='retry'&&stage!=='review'&&stage!=='verify')throw Error('Only reviewers may request fixes')
                    lane.history.push({assignment:cmd.id,worker:self.id,stage,outcome:cmd.outcome,result:cmd.text})
                    delete lane.active
                    if(cmd.outcome==='fail'||cmd.outcome==='retry'&&stage==='verify'){
                        lane.finished=true
                        job.reason=`Failed ${stage}`
                    }
                    else if(stage==='execute'&&job.review)lane.stage='review'
                    else if(stage==='review'&&cmd.outcome==='retry')lane.stage='fix'
                    else if(stage==='fix')lane.stage='verify'
                    else lane.finished=true
                    if(job.lanes.every(l=>l.finished))this.end(job,job.reason?'failed':'done',job.reason)
                    return {id:job.id,status:job.status}
                }
                throw Error('Unknown or inactive assignment')
            }
        }
    }
}

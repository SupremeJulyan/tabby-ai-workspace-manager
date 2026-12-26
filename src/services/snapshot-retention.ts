import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { agentActivity } from '../arw-cli/agent-activity'
import { pruneScript, snapshotMaintenanceCommand } from '../arw-cli/remote-snapshot'
import { TabbyRelayTransport } from '../adapters/transport'
import type { SSHSession } from '../adapters/ssh-compat'
import { logOperation } from './operation-log'

const day=86400000
const sessions=new WeakSet<SSHSession>()

async function cleanup(remote?:SSHSession):Promise<void>{
    try{
        if(!remote&&!['.arw-snapshots','.arw_snapshot'].some(name=>existsSync(join(homedir(),name))))return
        const {stdout}=remote
            ?await new TabbyRelayTransport(remote,'/').run(snapshotMaintenanceCommand(),AbortSignal.timeout(60000))
            :await promisify(execFile)(process.platform==='win32'?'python':'python3',['-I','-c',pruneScript],{timeout:60000,windowsHide:true})
        agentActivity.expireSnapshots(stdout.split(/\r?\n/).filter(id=>/^[a-f0-9-]{36}$/.test(id)))
    }catch(error){logOperation('清理过期快照',{error:String(error)})}
}

export function scheduleSnapshotCleanup(remote?:SSHSession):()=>void{
    if(remote){
        if(sessions.has(remote))return ()=>{}
        sessions.add(remote)
    }
    void cleanup(remote)
    const timer=setInterval(()=>void cleanup(remote),day)
    timer.unref?.()
    const stop=()=>{clearInterval(timer);if(remote)sessions.delete(remote)}
    remote?.willDestroy$?.subscribe(stop)
    return stop
}

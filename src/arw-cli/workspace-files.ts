import type { Workspace } from '../arw-tree/workspace'
import { RemotePathGuard } from '../security/remote-path'

/** Reads may leave the workspace; CLI writes remain scoped to its root. */
export function cliWorkspaceFiles(workspace:Workspace):Pick<Workspace,'list'|'read'>&{write(path:string,content:string,expectedHash?:string,signal?:AbortSignal):ReturnType<Workspace['write']>} {
    if(workspace.kind!=='remote')return workspace
    const guard=new RemotePathGuard(workspace.root,(command,signal)=>workspace.run(command,signal))
    const listings=new Map<string,ReturnType<Workspace['list']>>()
    return {
        list(path,signal){
            // Share only concurrent reads. Completed listings are never cached here.
            if(signal)return workspace.list(path,signal)
            const existing=listings.get(path)
            if(existing)return existing
            const pending=Promise.resolve().then(()=>workspace.list(path)).finally(()=>{
                if(listings.get(path)===pending)listings.delete(path)
            })
            listings.set(path,pending)
            return pending
        },
        // Versioned CLI writes (such as append) need a hash compatible with writeCli.
        read:(workspace.readCli ?? workspace.read).bind(workspace),
        async write(path,content,expectedHash,signal){
            await guard.resolve(path,true,signal)
            if(!workspace.writeCli)throw new Error('Remote workspace does not support independent CLI writes')
            return workspace.writeCli(path,content,expectedHash,signal)
        },
    }
}

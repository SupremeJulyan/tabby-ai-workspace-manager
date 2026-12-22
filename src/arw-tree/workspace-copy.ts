import { cp, mkdtemp, rm, lstat, rename } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkedLocalPath, deleteWorkspaceItem, fileActionPath } from './workspace-file-actions'
import { localWorkspace } from './workspace'
import { shellQuote } from '../shared/shell-quote'
import { workspacePath } from '../shared/workspace-path'
import type { Workspace } from './workspace'
import type { SSHSession } from '../adapters/ssh-compat'
import { transfer } from '../arw-cli/transfers'
import { sftpCopy } from '../adapters/sftp-copy'
import { RemotePathGuard } from '../security/remote-path'

export interface CopySource {workspace:Workspace; path:string; hostKey:string; remote?:SSHSession; paths?:string[]; cut?:boolean; busy?:boolean}
let clipboard:CopySource|undefined
export function copyWorkspaceItem(source:CopySource):void {clipboard=source}
export function clearWorkspaceClipboard(source=clipboard):void {if(clipboard===source)clipboard=undefined}
export function copiedWorkspaceItem():CopySource|undefined {return clipboard}

export function canPasteWorkspaceItem(source:CopySource,target:Workspace,hostKey:string):boolean {
    return source.workspace.kind!==target.kind||source.hostKey===hostKey||
        (target.kind==='remote'&&!!source.remote?.open)
}

async function copyDestination(source:CopySource,target:Workspace,directory:string):Promise<string> {
    const paths=workspacePath(target.kind),sourcePaths=workspacePath(source.workspace.kind),name=sourcePaths.basename(source.path)
    if(!name||paths.basename(name)!==name||name==='.'||name==='..'||(paths.sep==='\\'&&name.includes(':')))throw new Error('Invalid destination name')
    let isDirectory=false
    try {
        const parent=sourcePaths.dirname(source.path)
        const entries=await source.workspace.list(parent)
        isDirectory=entries.find(entry=>entry.name===name)?.directory??false
    } catch { /* Keep paste available for workspace adapters without parent listings. */ }
    const entries=typeof target.list==='function'?await target.list(directory):[]
    const names=new Set(entries.map(entry=>entry.name))
    if(!names.has(name))return paths.resolve(target.root,directory,name)
    if(source.cut)throw new Error('Destination already exists')
    const extension=isDirectory?'':paths.extname(name)
    const stem=extension?name.slice(0,-extension.length):name
    let candidate=`${stem} copy${extension}`,index=2
    while(names.has(candidate))candidate=`${stem} copy ${index++}${extension}`
    return paths.resolve(target.root,directory,candidate)
}

/** Compare every entry before removing the original, including empty directories. */
async function fingerprint(workspace:Workspace,path:string):Promise<string>{
    const paths=workspacePath(workspace.kind)
    const entry=(await workspace.list(paths.dirname(path))).find(item=>item.name===paths.basename(path))
    if(!entry||entry.symlink)throw new Error('Cannot verify source or destination')
    async function digest(input:string,directory:boolean):Promise<string>{
        if(directory){
            const hash=createHash('sha256')
            const entries=await workspace.list(input)
            for(const child of entries.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)){
                if(child.symlink||paths.basename(child.name)!==child.name)throw new Error('Unexpected link or invalid name')
                hash.update(JSON.stringify([child.name,await digest(paths.join(input,child.name),child.directory)]))
            }
            return 'dir:'+hash.digest('hex')
        }
        if(workspace.kind==='remote'){
            const result=await workspace.run('sha256sum < '+shellQuote(input))
            if(result.exitCode!==0||!/^([a-f0-9]{64})\s/.test(result.stdout))throw new Error('Remote file verification failed')
            return result.stdout.slice(0,64)
        }
        if(!(await lstat(input)).isFile())throw new Error('Expected a regular file')
        const hash=createHash('sha256')
        for await(const bytes of createReadStream(input))hash.update(bytes)
        return hash.digest('hex')
    }
    return digest(path,entry.directory)
}

async function checkPath(workspace:Workspace,path:string):Promise<void>{
    fileActionPath(workspace,path)
    if(workspace.kind==='local')await checkedLocalPath(workspace,path)
    else await new RemotePathGuard(workspace.root,(command,signal)=>workspace.run(command,signal)).resolve(path,true)
}

export async function pasteWorkspaceItem(source:CopySource,target:Workspace,directory:string,hostKey:string,targetRemote?:SSHSession,signal?:AbortSignal):Promise<void> {
    signal?.throwIfAborted()
    if(!canPasteWorkspaceItem(source,target,hostKey))throw new Error('Copy requires source and destination on the same host and account')
    fileActionPath(source.workspace,source.path)
    const paths=workspacePath(target.kind),destination=fileActionPath(target,await copyDestination(source,target,directory))
    const sameHost=source.workspace.kind===target.kind&&source.hostKey===hostKey
    if(sameHost&&destination.startsWith(source.path+paths.sep))throw new Error('Cannot paste into the source directory')
    if(source.cut){
        await checkPath(source.workspace,source.path)
        await checkPath(target,destination)
        if(sameHost&&target.kind==='remote'){
            const from=shellQuote(source.path),to=shellQuote(destination)
            const result=await target.run(`mv -n -T -- ${from} ${to} && test ! -e ${from} && test ! -L ${from}`)
            if(result.exitCode!==0)throw new Error(result.stderr||'Move failed')
            return
        }
        if(sameHost&&target.kind==='local'&&paths.parse(source.path).root===paths.parse(destination).root){
            const exists=await lstat(destination).catch(error=>{if(error.code!=='ENOENT')throw error})
            if(exists)throw new Error('Destination already exists')
            try {await rename(source.path,destination);return}
            catch(error){if((error as NodeJS.ErrnoException).code!=='EXDEV')throw error}
        }
    }
    await copyTo(source,target,destination,hostKey,targetRemote,signal)
    if(source.cut){
        const copied=await fingerprint(target,destination)
        if(await fingerprint(source.workspace,source.path)!==copied)throw new Error('Copy verification failed; original retained')
        signal?.throwIfAborted()
        await deleteWorkspaceItem(source.workspace,source.path)
    }
}

async function copyTo(source:CopySource,target:Workspace,destination:string,hostKey:string,targetRemote?:SSHSession,signal?:AbortSignal):Promise<void>{
    if(source.workspace.kind==='remote'&&target.kind==='remote'&&source.hostKey!==hostKey){
        if(!targetRemote?.open)throw new Error('Destination SSH session is disconnected')
        const root=await mkdtemp(join(tmpdir(),'arw-relay-'))
        try{
            const local=localWorkspace(root),path=join(root,'item')
            await copyTo(source,local,path,'local',undefined,signal)
            await copyTo({workspace:local,path,hostKey:'local'},target,destination,hostKey,targetRemote,signal)
        }finally{await rm(root,{recursive:true,force:true})}
        return
    }
    if(source.workspace.kind!==target.kind){
        const uploading=target.kind==='remote', remote=uploading?targetRemote:source.remote
        const remoteWorkspace=uploading?target:source.workspace
        if(!remote?.open)throw new Error('Source or destination SSH session is disconnected')
        signal?.throwIfAborted()
        const controller=new AbortController(),closed=remote.willDestroy$.subscribe(()=>controller.abort())
        const cancel=()=>controller.abort()
        signal?.addEventListener('abort',cancel,{once:true})
        remote.ref()
        try{
            const guard=new RemotePathGuard(remoteWorkspace.root,(command,signal)=>remoteWorkspace.run(command,signal))
            const copy=sftpCopy(()=>remote.openSFTP(),guard)
            const invoke=async(name:string,args:Record<string,unknown>):Promise<Record<string,unknown>>=>{
                if(name==='remote_list'){
                    const entries=await remoteWorkspace.list(String(args.path),controller.signal)
                    const offset=Number(args.cursor??0),limit=Number(args.limit??1000),end=offset+limit
                    return {entries:entries.slice(offset,end),truncated:end<entries.length,...(end<entries.length?{nextCursor:String(end)}:{})}
                }
                return await copy(args,args.action==='cancel'?new AbortController().signal:controller.signal) as Record<string,unknown>
            }
            await transfer(uploading?'upload':'download',{source:source.path,target:destination,recursive:true},invoke)
        }finally{signal?.removeEventListener('abort',cancel);closed.unsubscribe();controller.abort();remote.unref()}
        return
    }
    if(target.kind==='local'){
        await cp(source.path,destination,{recursive:true,force:false,errorOnExist:true,verbatimSymlinks:true})
        return
    }
    const from=shellQuote(source.path),to=shellQuote(destination)
    const result=await target.run(`if test -e ${to} || test -L ${to}; then echo 'Copy target already exists' >&2; exit 1; fi; cp -a -n -T -- ${from} ${to}`)
    if(result.exitCode!==0)throw new Error(result.stderr||'Copy failed')
}

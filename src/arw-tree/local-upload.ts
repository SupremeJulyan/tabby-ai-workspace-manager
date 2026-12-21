import { createReadStream } from 'node:fs'
import { lstat, mkdir, open, opendir, realpath, unlink } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { droppedLocalPaths } from '../adapters/sftp-upload'
import type { FileUpload } from 'tabby-core'

export function localFilePaths(files:FileList):string[] {
    const {webUtils}=require('electron')
    return droppedLocalPaths(files,file=>webUtils?.getPathForFile(file) || (file as File & {path:string}).path)
}

async function* chunks(file:FileUpload,signal:AbortSignal) {
    while(true){
        signal.throwIfAborted()
        if(file.isCancelled())throw new Error('Upload cancelled')
        const data=await file.read()
        if(!data.length)return
        yield data
    }
}

function contains(parent:string,path:string):boolean {
    const rel=relative(parent,path)
    return rel!=='..' && !rel.startsWith('..'+sep) && !isAbsolute(rel)
}

/** Local and WSL workspaces both expose host paths, including \\wsl.localhost shares. */
export async function uploadLocalItems(root:string,directory:string,sources:(string|FileUpload)[],signal:AbortSignal,progress:(name:string)=>void):Promise<void> {
    async function copy(source:string|FileUpload,parent:string):Promise<void> {
        signal.throwIfAborted()
        const name=typeof source==='string'?basename(source):source.getName()
        if(!name||name==='.'||name==='..'||basename(name)!==name)throw new Error('Invalid upload name')
        const path=join(parent,name)
        progress(name)
        let mode:number
        if(typeof source==='string'){
            const stat=await lstat(source)
            if(stat.isDirectory()){
                if(contains(await realpath(source),parent))throw new Error('Cannot copy a folder into itself')
                await mkdir(path)
                for await(const entry of await opendir(source))await copy(join(source,entry.name),path)
                return
            }
            if(!stat.isFile())throw new Error('Unsupported upload item: '+name)
            mode=stat.mode
        }else{
            mode=source.getMode()
        }
        const output=await open(path,'wx',mode & 0o777)
        try {
            // Tabby's Zone.js cannot patch Node's frozen stream abort listener options.
            // writeFile checks the signal between chunks and closes the iterator on abort.
            try { await output.writeFile(typeof source==='string'?createReadStream(source):chunks(source,signal),{signal}) }
            finally { await output.close() }
        } catch(error) {
            await unlink(path).catch(()=>undefined)
            throw error
        }
    }
    const pending=new Set(sources.filter((s):s is FileUpload=>typeof s!=='string'))
    try {
        const target=await realpath(resolve(root,directory))
        if(!contains(await realpath(root),target))throw new Error('Upload destination is outside the workspace')
        for(const source of sources){
            await copy(source,target)
            if(typeof source!=='string'){pending.delete(source);source.close()}
        }
    }finally{
        for(const file of pending)if(!file.isCancelled())file.cancel()
    }
}

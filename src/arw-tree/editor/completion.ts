import { completeAnyWord, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete'
import { posix, win32 } from 'node:path'
import type { Workspace } from '../workspace'
import { openFileTexts } from '../../services/opened-files.service'

export interface CompletionDocument {
    workspace: Workspace
    filePath: string
}

function pathPrefix(context:CompletionContext) {
    return context.matchBefore(/(?:["'\x60]|\]\()\.{1,2}\/[^"'\x60\r\n)]*$/)
}

export async function documentWords(context:CompletionContext):Promise<CompletionResult|null> {
    if(context.state.readOnly || pathPrefix(context))return null
    const result=await completeAnyWord(context)
    if(!result)return null
    // Leave plain words untyped so CodeMirror can merge them with language symbols.
    const options=result.options.filter(({label})=>!/^\d+$/.test(label)).map(({label})=>({label}))
    return {...result,options}
}

export function workspaceWords(document:CompletionDocument) {
    return (context:CompletionContext):CompletionResult|null => {
        if(context.state.readOnly || pathPrefix(context))return null
        const token=context.matchBefore(/[\p{L}\p{N}_$]+$/u)
        if(!context.explicit && (!token || token.text.length<2))return null
        const names=new Set<string>()
        let budget=128*1024
        for(const text of openFileTexts(document.workspace,document.filePath)){
            const sample=text.slice(0,Math.min(budget,32768))
            budget-=sample.length
            for(const match of sample.matchAll(/[\p{L}_$][\p{L}\p{N}_$]{2,63}/gu)){
                names.add(match[0])
                if(names.size>=1500)break
            }
            if(!budget || names.size>=1500)break
        }
        if(!names.size)return null
        return {from:token?.from??context.pos, options:Array.from(names,label=>({label})),
            validFor:/^[\p{L}\p{N}_$]*$/u}
    }
}

// Resolve only relative paths. Never descend into a user-typed symlink or list outside the workspace.
export function workspacePaths(document:CompletionDocument) {
    return async (context:CompletionContext):Promise<CompletionResult|null> => {
        const match=pathPrefix(context)
        if(!match || context.state.readOnly)return null
        const {workspace,filePath}=document
        const paths=workspace.kind==='local' && /^(?:[a-z]:[\\/]|\\\\)/i.test(workspace.root)?win32:posix
        const relative=paths.isAbsolute(filePath)?paths.relative(workspace.root,filePath):filePath
        if(paths.isAbsolute(relative) || relative.split(paths.sep).includes('..'))return null
        const slash=match.text.lastIndexOf('/')
        const prefix=match.text.slice(match.text.startsWith('](')?2:1,slash)
        if(/[\\:\0]/.test(prefix))return null
        const parts=prefix.split('/')
        let directory=paths.dirname(relative)
        while(parts[0]==='.' || parts[0]==='..'){
            if(parts.shift()==='..'){
                if(directory==='.')return null
                directory=paths.dirname(directory)
            }
        }
        if(parts.length>12 || parts.some(part=>!part || part==='.' || part==='..'))return null
        const controller=new AbortController()
        context.addEventListener('abort',()=>controller.abort())
        const timer=setTimeout(()=>controller.abort(),5000)
        try {
            let entries=await workspace.list(directory,controller.signal)
            for(const part of parts){
                if(controller.signal.aborted || !entries.some(e=>!e.symlink && e.directory && e.name===part))return null
                directory=paths.join(directory,part)
                entries=await workspace.list(directory,controller.signal)
            }
            if(controller.signal.aborted)return null
            const options=entries.filter(e=>!e.symlink && !/[\r\n\\\/]/.test(e.name) && !e.name.includes(match.text[0]))
                .map(e=>({label:e.name+(e.directory?'/':''),type:e.directory?'folder':'file',boost:e.directory?10:0}))
            return {from:match.from+slash+1,options,validFor:/^[^/"'\x60\r\n)]*$/}
        } catch { return null }
        finally {clearTimeout(timer)}
    }
}

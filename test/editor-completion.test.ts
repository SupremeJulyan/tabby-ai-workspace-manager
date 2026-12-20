import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EditorState } from '@codemirror/state'
import { CompletionContext, completeFromList, type Completion, type CompletionSource } from '@codemirror/autocomplete'
import { workspacePaths, workspaceWords, documentWords } from '../src/arw-tree/editor/completion'
import { languageExtensions } from '../src/arw-tree/editor/languages'
import { localWorkspace, type Workspace } from '../src/arw-tree/workspace'
import { registerOpenedWorkspaceFile } from '../src/services/opened-files.service'

function context(doc:string,file='example.ts'){
    const state=EditorState.create({doc,extensions:languageExtensions(file,doc)})
    return new CompletionContext(state,doc.length,false)
}

test('language providers supply keywords, local symbols, words and snippets',async()=>{
    for(const [file,source,expected] of [
        ['example.ts','cons','const'],['demo.py','pri','print'],['demo.sh','wh','while'],
        ['main.go','fun','func'],['app.js','const favoriteColor = 3;\nfav','favoriteColor'],
    ]){
        const ctx=context(source,file)
        const providers=ctx.state.languageDataAt<CompletionSource | (Completion|string)[]>('autocomplete',ctx.pos)
        const results=await Promise.all(providers.map(provider=>Array.isArray(provider)?completeFromList(provider)(ctx):provider(ctx)))
        assert.ok(results.some(result=>result?.options.some(option=>option.label===expected)),file)
    }
    const words=await documentWords(context('favoriteColor\nfav','sample.txt'))
    assert.ok(words?.options.some(option=>option.label==='favoriteColor'))
})

test('other open buffers contribute live words only for the same workspace and connection',()=>{
    const workspace={kind:'remote',host:'server',root:'/project',identityKey:'user1'} as Workspace
    const source=workspaceWords({workspace,filePath:'main.ts'})
    let text='favoriteColor'
    const register=(other:Workspace)=>registerOpenedWorkspaceFile({workspace:other,filePath:'other.ts',text:()=>text,refresh:async()=>{}})
    const first=register({...workspace,identityKey:'user2'}), second=register({...workspace,root:'/elsewhere'})
    const ctx=context('fav')
    try {
        assert.equal(source(ctx),null)
        const close=register(workspace)
        try {
            assert.equal(source(ctx)?.options[0].label,'favoriteColor')
            text='favoriteView'
            assert.equal(source(ctx)?.options[0].label,'favoriteView')
        }finally{close()}
        assert.equal(source(ctx),null)
    }finally{first();second()}
})

test('local path completion resolves siblings and directories from an absolute editor path',async()=>{
    const root=await mkdtemp(join(tmpdir(),'arw-editor-'))
    try{
        await mkdir(join(root,'src','nested'),{recursive:true})
        await writeFile(join(root,'src','nested','helper.ts'),'')
        const paths=workspacePaths({workspace:localWorkspace(root),filePath:join(root,'src','app.ts')})
        const listing=await paths(context("import './"))
        assert.equal(listing?.options[0].label,'nested/')
        const doc='import "./nested/he'
        const file=await paths(context(doc))
        assert.equal(file?.options[0].label,'helper.ts')
        assert.equal(file?.from,doc.length-2)
        assert.equal(await paths(context('import "../../')),null)
    } finally {await rm(root,{recursive:true,force:true})}
})

test('SSH and WSL paths use workspace.list and reject escapes, symlinks and absolute inputs',async()=>{
    for(const remote of [true,false]){
        const calls:string[]=[]
        const workspace={
            kind:remote?'remote':'local',root:remote?'/project':'\\\\wsl.localhost\\Ubuntu\\home\\project',
            executionEnvironment:remote?undefined:'wsl',
            list:async(path:string)=>{
                calls.push(path)
                return [{name:'linked',symlink:true,directory:true},{name:'assets',directory:true,symlink:false}]
            },
        } as unknown as Workspace
        const paths=workspacePaths({workspace,filePath:remote?'src/main.ts':'src\\main.ts'})
        for(const input of ['"../../','"/etc/','"C:/','"../foo/../','console.log(']){
            assert.equal(await paths(context(input)),null)
        }
        assert.deepEqual(calls,[])
        const result=await paths(context('[image](../'))
        assert.deepEqual(result?.options.map(option=>option.label),['assets/'])
        assert.equal(await paths(context('"./linked/')),null)
        assert.deepEqual(calls,['.','src'])
        workspace.list=async()=>{throw new Error('offline')}
        assert.equal(await paths(context('"./')),null)
    }
})


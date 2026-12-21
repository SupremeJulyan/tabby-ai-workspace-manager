import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { uploadLocalItems } from '../src/arw-tree/local-upload'

test('local folder imports reject self-copy and descendants before creating anything',async t=>{
    const root=await mkdtemp(join(tmpdir(),'arw-import-'))
    t.after(()=>rm(root,{recursive:true,force:true}))
    const source=join(root,'source')
    await mkdir(join(source,'child'),{recursive:true})
    const copy=(directory:string)=>uploadLocalItems(root,directory,[source],new AbortController().signal,()=>{})
    await assert.rejects(copy(source),/itself/)
    await assert.rejects(copy('source/child'),/itself/)
    await assert.rejects(copy('..'),/outside/)
    assert.deepEqual(await readdir(source),['child'])
    assert.deepEqual(await readdir(join(source,'child')),[])
})

test('folder uploads retain empty directories, binary contents and existing files',async t=>{
    const root=await mkdtemp(join(tmpdir(),'arw-import-'))
    t.after(()=>rm(root,{recursive:true,force:true}))
    const source=join(root,'source'), target=join(root,'target')
    await mkdir(join(source,'empty'),{recursive:true})
    await mkdir(target)
    const data=Buffer.alloc(300000,0xff)
    await writeFile(join(source,'file'),data)
    const copy=()=>uploadLocalItems(root,'target',[source],new AbortController().signal,()=>{})
    await copy()
    await assert.rejects(copy(),{code:'EEXIST'})
    assert.deepEqual(await readFile(join(target,'source','file')),data)
    assert.deepEqual(await readdir(join(target,'source','empty')),[])
})

import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, mkdir, writeFile, readFile, readdir, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Subject} from 'rxjs'
import type {DirectoryUpload, FileUpload} from 'tabby-core'
import {uploadLocalPaths, uploadSftpItems, droppedLocalPaths} from '../src/adapters/sftp-upload'
import {localWorkspace} from '../src/arw-tree/workspace'
import {sftpFixture} from './sftp-copy-fixture'
import type {SSHSession} from '../src/adapters/ssh-compat'

test('desktop uploads preserve nested and empty directories, stream binary files, and refuse collisions', {skip:process.platform==='win32'}, async t => {
    const root = await mkdtemp(join(tmpdir(), 'arw-drop-'))
    t.after(() => rm(root, {recursive: true, force: true}))
    const source = join(root, 'local'), remote = join(root, 'remote')
    await mkdir(join(source, 'folder', 'empty'), {recursive: true}); await mkdir(remote)
    const bytes = Buffer.alloc(700000, 123)
    await writeFile(join(source, 'folder', 'binary'), bytes)
    await writeFile(join(source, 'single'), 'hello')
    const closed = new Subject<void>(); let refs = 0
    const session = {open: true, ref(){refs++}, unref(){refs--}, willDestroy$: closed,
        openSFTP: async () => sftpFixture()} as unknown as SSHSession
    const workspace = localWorkspace(remote), signal = new AbortController().signal
    await uploadLocalPaths(session, workspace, [join(source, 'folder'), join(source, 'single')], '.', signal)
    assert.deepEqual(await readFile(join(remote, 'folder', 'binary')), bytes)
    assert.deepEqual(await readdir(join(remote, 'folder', 'empty')), [])
    await assert.rejects(uploadLocalPaths(session, workspace, [join(source, 'single')], '.', signal), /exists/)
    assert.equal(await readFile(join(remote, 'single'), 'utf8'), 'hello')
    assert.equal(refs, 0)
    await assert.rejects(uploadLocalPaths(session, workspace, [join(source, 'single')], '../', signal), /outside|escape|boundary/i)
    const controller = new AbortController()
    await assert.rejects(uploadLocalPaths(session, workspace, [join(source, 'single')], '.', controller.signal, () => controller.abort()))
    assert.equal(refs, 0)
})

test('desktop drops resolve native paths, deduplicate entries, and reject missing paths', () => {
    const files = [{name: 'a'}, {name: 'a'}] as unknown as FileList
    assert.deepEqual(droppedLocalPaths(files, file => `/local/${file.name}`), ['/local/a'])
    assert.throws(() => droppedLocalPaths(files, () => ''), /local file path/)
})

test('native Tabby upload transfers retain progress objects and stream nested files without overwriting', {skip:process.platform==='win32'}, async t => {
    const root=await mkdtemp(join(tmpdir(),'arw-native-upload-'))
    t.after(()=>rm(root,{recursive:true,force:true}))
    const remote=join(root,'remote')
    await mkdir(remote)
    const closed=new Subject<void>()
    let refs=0
    const session={open:true,ref(){refs++},unref(){refs--},willDestroy$:closed,openSFTP:async()=>sftpFixture()} as unknown as SSHSession
    const makeFile=(name:string,content:Buffer):FileUpload=>{
        let offset=0,cancelled=false,complete=false
        return {
            getName:()=>name,getMode:()=>0o644,getSize:()=>content.length,
            async read(){const chunk=content.subarray(offset,offset+256*1024);offset+=chunk.length;return chunk},
            close(){complete=true},cancel(){cancelled=true},isCancelled:()=>cancelled,isComplete:()=>complete,
            getCompletedBytes:()=>offset,getSpeed:()=>0,
        } as FileUpload
    }
    const directory=(name:string,children:(DirectoryUpload|FileUpload)[]=[]):DirectoryUpload=>({
        getName:()=>name,getChildrens:()=>children,pushChildren(child){children.push(child)},
    } as DirectoryUpload)
    const folder=directory('folder')
    folder.pushChildren(directory('empty'))
    const payload=Buffer.alloc(400000,0x81)
    folder.pushChildren(makeFile('binary',payload))
    const rootUpload=directory('')
    rootUpload.pushChildren(folder)
    const workspace=localWorkspace(remote)
    const progress:string[]=[]
    await uploadSftpItems(session,workspace,[rootUpload,makeFile('single',Buffer.from('native'))],'.',new AbortController().signal,name=>progress.push(name))
    assert.deepEqual(await readFile(join(remote,'folder','binary')),payload)
    assert.deepEqual(await readdir(join(remote,'folder','empty')),[])
    assert.equal(await readFile(join(remote,'single'),'utf8'),'native')
    assert.deepEqual(progress,['binary','single'])
    await assert.rejects(uploadSftpItems(session,workspace,[makeFile('single',Buffer.from('replacement'))],'.',new AbortController().signal),/exists/)
    assert.equal(await readFile(join(remote,'single'),'utf8'),'native')
    assert.equal(refs,0)
})

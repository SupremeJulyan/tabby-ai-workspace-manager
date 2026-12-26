import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localWorkspace } from '../src/arw-tree/workspace'
import { pasteWorkspaceItem } from '../src/arw-tree/workspace-copy'

test('copy between local workspaces handles files and directories without overwrite',async()=>{
    const root=await mkdtemp(join(tmpdir(),'arw-copy-'))
    try{
        const from=join(root,'from'),to=join(root,'to')
        await mkdir(join(from,'folder'),{recursive:true});await mkdir(to)
        await writeFile(join(from,'folder','data.bin'),Buffer.from([0,1,255]))
        const source=localWorkspace(from),target=localWorkspace(to)
        await pasteWorkspaceItem({workspace:source,path:join(from,'folder'),hostKey:'local'},target,'.','local')
        assert.deepEqual(await readFile(join(to,'folder','data.bin')),Buffer.from([0,1,255]))
        await pasteWorkspaceItem({workspace:source,path:join(from,'folder'),hostKey:'local'},target,'.','local')
        assert.deepEqual(await readFile(join(to,'folder copy','data.bin')),Buffer.from([0,1,255]))
        await pasteWorkspaceItem({workspace:source,path:join(from,'folder'),hostKey:'local'},target,'.','local')
        assert.deepEqual(await readFile(join(to,'folder copy 2','data.bin')),Buffer.from([0,1,255]))
        await assert.rejects(pasteWorkspaceItem({workspace:source,path:join(from,'folder'),hostKey:'local'},target,'.','other'),/same host/)
    }finally{await rm(root,{recursive:true,force:true})}
})

test('same-workspace remote copy uses quoted host command and rejects different host identity',async()=>{
    const commands:string[]=[]
    const target:any={kind:'remote',root:'/target',host:'server',async run(command:string){commands.push(command);return {exitCode:0,stdout:'',stderr:''}}}
    const source=target
    await pasteWorkspaceItem({workspace:source,path:"/target/it's file",hostKey:'server:alice'},target,'nested','server:alice')
    assert.match(commands[0],/cp -a -n -T/)
    assert.match(commands[0],/target\/nested/)
    await assert.rejects(pasteWorkspaceItem({workspace:source,path:'/source/file',hostKey:'server:bob'},target,'.','server:alice'),/same host/)
    assert.equal(commands.length,1)
})

test('paste between local, WSL and SSH workspaces verifies cuts, including an SSH relay', {skip:process.platform!=='linux'}, async t=>{
    const {sftpFixture}=await import('./sftp-copy-fixture')
    const {Subject}=await import('rxjs')
    const {terminalLocalWorkspace}=await import('../src/adapters/wsl-workspace')
    const root=await mkdtemp(join(tmpdir(),'arw-paste-'))
    t.after(()=>rm(root,{recursive:true,force:true}))
    const local=localWorkspace(join(root,'local'))
    const wsl=terminalLocalWorkspace(join(root,'guest'),{profile:{type:'local',options:{command:'wsl.exe',args:[]}}},'win32')
    assert.equal(wsl.executionEnvironment,'wsl')
    const ssh=(host:string)=>({...localWorkspace(join(root,host)),kind:'remote' as const,host})
    const first=ssh('first'),second=ssh('second')
    const session:any={open:true,willDestroy$:new Subject(),ref(){},unref(){},async openSFTP(){return sftpFixture()}}
    const key=(w:typeof local)=>w.kind==='remote'?w.host:'local'
    for(const w of [local,wsl,first,second])await mkdir(w.root)
    const bytes=Buffer.alloc(345678,0xab)
    for(const [i,[from,to]] of [[local,wsl],[wsl,local],[first,wsl],[wsl,first],[local,first],[first,local],[first,second]].entries()){
        for(const cut of [false,true]){
            const name='folder '+i+cut,path=join(from.root,name)
            await mkdir(path);await writeFile(join(path,'a.bin'),bytes)
            const source={workspace:from,path,hostKey:key(from),remote:session,cut}
            await pasteWorkspaceItem(source,to,'.',key(to),session)
            assert.deepEqual(await readFile(join(to.root,name,'a.bin')),bytes)
            if(cut)await assert.rejects(readFile(join(path,'a.bin')),{code:'ENOENT'})
            else {
                await assert.rejects(pasteWorkspaceItem({...source,cut:true},to,'.',key(to),session),/already exists/)
                assert.deepEqual(await readFile(join(path,'a.bin')),bytes)
            }
        }
    }
    // Distinct roots on one account also go through the relay, including the disk threshold.
    for(const size of [2097151,2097152]){
        const payload=Buffer.alloc(size,0xee),path=join(first.root,String(size))
        await writeFile(path,payload)
        const progress:string[]=[]
        await pasteWorkspaceItem({workspace:first,path,hostKey:'same',remote:session},second,'.','same',session,undefined,
            direction=>{progress.push(direction);return {advance(){},finish(){},isCancelled:()=>false}})
        assert.deepEqual(progress,['read','write'])
        assert.deepEqual(await readFile(join(second.root,String(size))),payload)
    }
    const path=join(local.root,'keep')
    await writeFile(path,'original')
    const run=second.run
    second.run=(command,...args)=>command.startsWith('sha256sum')?Promise.resolve({stdout:'0'.repeat(64)+'  -',exitCode:0,stderr:''}):run(command,...args)
    await assert.rejects(pasteWorkspaceItem({workspace:local,path,hostKey:'local',cut:true},second,'.',key(second),session),/verification failed/)
    assert.equal(await readFile(path,'utf8'),'original')
})

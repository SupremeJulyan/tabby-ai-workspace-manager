import { retainExecEventBuffers } from './exec-event-buffers'
import { t } from '../shared/i18n'
import { previewLimit } from '../shared/read-bytes'
import { checkFileReadSize, checkFileWriteSize } from '../shared/file-size-policy'
import { posix } from 'path'
import { randomUUID } from 'crypto'
import { OPEN_READ } from 'russh'
import { Workspace } from '../arw-tree/workspace'
import type { SSHSession } from './ssh-compat'
import { TabbyRelayTransport } from './transport'
import { RemotePathGuard } from '../security/remote-path'
import { commandBoundaryTargets } from '../security/command-policy'
import { optionalSftp } from './optional-sftp'
import { listShellDirectory, readShellText, readShellByteRange, parseShellDirectory } from './shell-files'
import { notifyWorkspaceChange } from '../shared/workspace-changes'
import { textFileLimit } from '../arw-tree/workspace'
import { executeChannel } from '../shared/exec-channel'
import { shellQuote } from '../shared/shell-quote'
import { SaveConfirmation, SaveConfirmationState } from './save-confirmation'
import { logFileRecovery } from '../services/file-recovery-log'
import { leafName } from '../shared/workspace-name'
import { saveRemoteText } from './remote-save'
import { readSftpText, saveSftpText, sftpContentHash, sftpPermissions } from './sftp-text'
import { readSftpBytes, readSftpPrefix } from './sftp-read'

class BackgroundDirectoryLimit extends Error {}

const workspaceSessions = new WeakMap<Workspace, SSHSession>()
const saveConfirmations=new WeakMap<SSHSession,SaveConfirmation>()
const profileSaveStates=new Map<string,SaveConfirmationState>()
export const remoteWorkspaceSession = (workspace: Workspace): SSHSession|undefined => workspaceSessions.get(workspace.sourceWorkspace ?? workspace)
interface WritePriority { active:number; waiters:Set<()=>void> }
const writePriorities=new WeakMap<SSHSession,WritePriority>()
const writePriority=(session:SSHSession)=>{
    let priority=writePriorities.get(session)
    if(!priority){priority={active:0,waiters:new Set()};writePriorities.set(session,priority)}
    return priority
}
const waitForForegroundWrites=(priority:WritePriority,signal:AbortSignal)=>new Promise<void>((resolve,reject)=>{
    if(priority.active===0){resolve();return}
    const done=()=>{signal.removeEventListener('abort',abort);priority.waiters.delete(done);resolve()}
    const abort=()=>{priority.waiters.delete(done);reject(signal.reason??new Error(t('操作已取消')))}
    priority.waiters.add(done)
    signal.addEventListener('abort',abort,{once:true})
    if(signal.aborted)abort()
})
const finishForegroundWrite=(priority:WritePriority)=>{
    priority.active--
    if(priority.active===0)for(const done of [...priority.waiters])done()
}

export function remoteWorkspace (session: SSHSession, root: string): Workspace {
    const transport = new TabbyRelayTransport(session, root)
    const guard = new RemotePathGuard(root, (command, signal) => transport.run(command, signal))
    // Older Tabby SFTP adapters replace omitted attributes with zero. Recover
    // metadata over the same SSH connection before using it for save validation.
    const workspaceSftp=async()=>{
        const sftp=await optionalSftp(session)
        if(!sftp)return undefined
        const wrapped=Object.create(sftp) as typeof sftp
        wrapped.stat=async target=>{
            const info=await sftp.stat(target)
            if(info.mode!==0&&Number.isFinite(info.modified?.getTime())&&info.modified.getTime()!==0)return info
            const result=await transport.run(`stat -c '%a %Y' -- ${shellQuote(target)}`,AbortSignal.timeout(15000))
            const match=result.stdout.trim().match(/^([0-7]{1,6}) (-?\d+)$/)
            if(result.exitCode!==0||!match)throw new Error(t('无法读取远端文件的修改时间或大小'))
            return {...info,mode:parseInt(match[1],8),modified:new Date(Number(match[2])*1000)}
        }
        return wrapped
    }
    const priority=writePriority(session)
    let confirmations=saveConfirmations.get(session)
    if(!confirmations){
        const profile=session.profile
        const key=profile.id?JSON.stringify([profile.id,profile.options.host,profile.options.port,session.authUsername??profile.options.user]):undefined
        const state=key?profileSaveStates.get(key)??new SaveConfirmationState():new SaveConfirmationState()
        if(key)profileSaveStates.set(key,state)
        confirmations=new SaveConfirmation(listener=>session.willDestroy$?.subscribe(listener)??{unsubscribe(){}},()=>session.open,30000,state)
        saveConfirmations.set(session,confirmations)
    }
    const saves=confirmations
    const timedReadStep=async<T>(input:string,stage:string,action:()=>Promise<T>,details:Record<string,unknown>={}):Promise<T>=>{
        const started=performance.now()
        try{const value=await action();logFileRecovery('remote-file-read-step',{stage,filePath:input,root,host:session.profile.options.host,durationMs:Math.round((performance.now()-started)*100)/100,...details});return value}
        catch(error){logFileRecovery('remote-file-read-step',{stage,filePath:input,root,host:session.profile.options.host,durationMs:Math.round((performance.now()-started)*100)/100,error:String(error),...details});throw error}
    }
    const saveKey=(input:string)=>posix.resolve(root,input)
    const permissions=(metadata:string)=>{
        const [mode,uid,gid]=metadata.split(':').slice(3,6)
        return `${(parseInt(mode,8)&0o1777).toString(8)}:${uid}:${gid}`
    }
    const read = async (input: string,signal?:AbortSignal,hashContents=false) => {
        signal?.throwIfAborted()
        if (!session.open) throw new Error(t('SSH 已断开'))
        const sftp = await workspaceSftp()
        signal?.throwIfAborted()
        if (sftp) return readSftpText(sftp,posix.resolve(root,input),signal,undefined,hashContents)
        const target = await guard.resolveRead(input,signal)
        return readShellText(transport, target,signal)
    }
    const workspace: Workspace = {
        id: randomUUID(), kind: 'remote', root, host: session.profile.options.host,
        identityKey:JSON.stringify([session.profile.id??null,session.profile.options.host,session.profile.options.port??22,session.authUsername??session.profile.options.user??'']),
        name: leafName(root), titleName: leafName(root),
        label: `${session.authUsername ?? session.profile.options.user ?? ''}@${session.profile.options.host}:${root}`,
        async watchSnapshot(directories, changed, signal) {
            const sftp = await workspaceSftp()
            const watched=new Map<string,string>()
            const snapshot=async(input:string)=>{
                signal.throwIfAborted()
                await waitForForegroundWrites(priority,signal)
                const target = sftp?posix.resolve(root,input):await guard.resolveRead(input, signal)
                await waitForForegroundWrites(priority,signal)
                if(sftp){
                    const entries=await sftp.readdir(target)
                    if(entries.length>2000)throw new BackgroundDirectoryLimit(t('目录条目超过 2000，已停止后台目录检测。'))
                    return entries.map(entry=>`${entry.name}\0${entry.isDirectory}\0${entry.isSymlink}\0${entry.size}\0${entry.modified instanceof Date?entry.modified.getTime():String(entry.modified)}`).sort().join('\0')
                }
                if (!session.open || !('openSessionChannel' in session.ssh)) throw new Error(t('SSH 已断开'))
                const channel = await session.ssh.activateChannel(await session.ssh.openSessionChannel())
                const release=retainExecEventBuffers(session.ssh,channel)
                const closed = session.willDestroy$.subscribe(() => { void channel.close().catch(() => undefined) })
                try{
                    const result=await executeChannel(channel,`find -- ${shellQuote(target)} -mindepth 1 -maxdepth 1 -printf '%f\\0%y\\0%l\\0%s\\0%T@\\0'`,root,{signal,maxBytes:512*1024,timeoutMs:3000})
                    if(result.truncated)throw new BackgroundDirectoryLimit(t('目录过大，已停止后台目录检测。'))
                    if(result.exitCode!==0)throw new Error(result.stderr.trim()||t('无法读取远程目录状态'))
                    const entries:string[]=[],fields=result.stdout.split('\0')
                    for(let index=0;index+4<fields.length;index+=5)entries.push(fields.slice(index,index+5).join('\0'))
                    if(entries.length>2000)throw new BackgroundDirectoryLimit(t('目录条目超过 2000，已停止后台目录检测。'))
                    return entries.sort().join('\0')
                }finally{closed.unsubscribe();release()}
            }
            const poll=async(initial=false)=>{
                signal.throwIfAborted()
                await waitForForegroundWrites(priority,signal)
                const inputs=[...new Set(directories())].slice(0,32)
                if(!inputs.length)throw new Error(t('没有可检测的远程目录'))
                const changedInputs:string[]=[]
                for(const input of inputs){
                    try{
                        const current=await snapshot(input)
                        const previous=watched.get(input)
                        watched.set(input,current)
                        if(!initial&&previous!==undefined&&previous!==current)changedInputs.push(input)
                    }catch(error){
                        if(signal.aborted||error instanceof BackgroundDirectoryLimit)throw error
                        if(watched.has(input)){
                            watched.delete(input)
                            if(!initial)changedInputs.push(input)
                        }else if(initial&&input===inputs[0])throw error
                    }
                }
                for(const input of [...watched.keys()])if(!inputs.includes(input))watched.delete(input)
                if(changedInputs.length)changed([...new Set(changedInputs)])
            }
            await poll(true)
            while(!signal.aborted){
                await new Promise<void>(resolve=>{
                    const timer=setTimeout(()=>{signal.removeEventListener('abort',abort);resolve()},5000)
                    const abort=()=>{clearTimeout(timer);resolve()}
                    signal.addEventListener('abort',abort,{once:true})
                })
                if(signal.aborted)break
                try{
                    await poll()
                }catch(error){if(!signal.aborted)throw error}
            }
        },
        async listForGit(input,limit,signal) {
            signal?.throwIfAborted()
            if(!Number.isSafeInteger(limit)||limit<1||limit>2000)throw new Error('Invalid Git directory limit')
            // Stream only a bounded prefix; SFTP readdir materializes the entire directory.
            // Resolve the read path in the same channel to avoid an extra SSH round trip per directory.
            const result=await transport.run(`${guard.resolveReadScript(input)}
cd -- "$_arw_read_path" || exit $?
printf 'ARW_DIRECTORY_V1\\000'
find . -mindepth 1 -maxdepth 1 \\( -type d -o -type f -o -type l \\) -printf '%y\\000%f\\000' | head -z -n ${2*(limit+1)}`,signal??AbortSignal.timeout(3000),{maxBytes:512*1024})
            signal?.throwIfAborted()
            if(result.exitCode!==0||result.truncated||result.stderr.trim())throw new Error(result.stderr.trim()||t('无法通过 SSH 读取远程目录'))
            const entries=parseShellDirectory(result.stdout,input)
            return {entries:entries.slice(0,limit),truncated:entries.length>limit}
        },
        async list(input, signal) {
            signal?.throwIfAborted()
            if (!session.open) throw new Error(t('SSH 已断开'))
            const sftp = await workspaceSftp()
            if(!sftp)return listShellDirectory(transport,await guard.resolveRead(input,signal??AbortSignal.timeout(30000)),input,signal)
            signal?.throwIfAborted()
            const files=await sftp.readdir(posix.resolve(root,input))
            signal?.throwIfAborted()
            return files.filter(file => !['.', '..'].includes(file.name))
                .map(file => ({ name: file.name, path: posix.join(input, file.name), directory: file.isDirectory, symlink: file.isSymlink }))
                .sort((a,b) => Number(b.directory)-Number(a.directory) || a.name.localeCompare(b.name))
        },
        read,
        saveIssue:input=>saves.issue(saveKey(input)),
        async verifySave(input){
            let file:Awaited<ReturnType<typeof read>>|undefined
            await saves.verify(saveKey(input),async signal=>{
                const sftp=await workspaceSftp()
                if(sftp){
                    const target=posix.resolve(root,input),before=await sftp.stat(target)
                    file=await readSftpText(sftp,target,signal,before)
                    const after=await sftp.stat(target)
                    const mode=sftpPermissions(after)
                    if(before.size!==after.size||sftpPermissions(before)!==mode||mode===undefined)
                        throw new Error(t('远端内容或权限不一致，异常标记保留'))
                    return {content:file.content,permissions:mode}
                }
                const target=await guard.resolve(input,false,signal)
                const before=await guard.metadata(target,signal)
                file=await read(input,signal)
                const after=await guard.metadata(target,signal)
                if(before!==after)throw new Error(t('远端内容或权限不一致，异常标记保留'))
                return {content:file.content,permissions:permissions(after)}
            })
            notifyWorkspaceChange(workspace)
            return file??await read(input)
        },
        async reloadSave(input){
            const file=await saves.reload(saveKey(input),signal=>read(input,signal))
            notifyWorkspaceChange(workspace)
            return file
        },
        async readBytes(input,maxBytes,signal){
            previewLimit(maxBytes);signal?.throwIfAborted()
            if(!session.open)throw new Error(t('SSH 已断开'))
            const sftp=await workspaceSftp()
            if(!sftp)throw new Error(t('当前 SSH 会话不支持 SFTP 二进制预览'))
            const target=posix.resolve(root,input),info=await sftp.stat(target)
            if(info.isDirectory)throw new Error(t('只能预览普通文件'))
            checkFileReadSize('remote',info.size)
            if(!Number.isSafeInteger(info.size)||info.size<0||info.size>maxBytes)throw new Error(t`预览上限为 ${Math.floor(maxBytes/1024/1024)} MiB`)
            const file=await sftp.open(target,OPEN_READ)
            try{
                return await readSftpBytes(file,info.size,signal)
            }finally{await file.close()}
        },
        async fileSize(input,signal){
            signal?.throwIfAborted()
            if(!session.open)throw new Error(t('SSH 已断开'))
            const sftp=await timedReadStep(input,'sftp-ready',()=>optionalSftp(session))
            if(sftp){
                const info=await timedReadStep(input,'file-size-stat',()=>sftp.stat(posix.resolve(root,input)))
                if(info.isDirectory)throw new Error(t('只能预览普通文件'))
                return info.size
            }
            const target=await guard.resolveRead(input,signal)
            const quoted=shellQuote(target)
            const result=await timedReadStep(input,'shell-file-size-stat',()=>transport.run(`test -f ${quoted} && stat -c '%s' -- ${quoted}`,signal,{maxBytes:1024}))
            const size=result.stdout.trim()
            if(result.exitCode!==0||!/^\d+$/.test(size)||!Number.isSafeInteger(Number(size))){
                throw new Error(t('无法读取远端文件的修改时间或大小'))
            }
            return Number(size)
        },
        async readByteRange(input,offset,maxBytes,signal){
            previewLimit(maxBytes);if(!Number.isSafeInteger(offset)||offset<0)throw new Error('Invalid preview offset');signal?.throwIfAborted()
            if(!session.open)throw new Error(t('SSH 已断开'))
            const sftp=offset===0?await timedReadStep(input,'sftp-ready',()=>optionalSftp(session),{offset}):undefined
            if(!sftp){
                const target=await timedReadStep(input,'resolve-range-path',()=>guard.resolveRead(input,signal),{offset})
                return timedReadStep(input,'shell-range-read',()=>readShellByteRange(transport,target,offset,maxBytes,signal),{offset,maxBytes})
            }
            const target=posix.resolve(root,input),before=await timedReadStep(input,'range-stat-before',()=>sftp.stat(target),{offset});if(before.isDirectory)throw new Error(t('只能预览普通文件'))
            checkFileReadSize('remote',before.size)
            if(offset>before.size)throw new Error(t('远程文件在读取时发生变化，请重新打开'))
            const length=Math.min(maxBytes,before.size-offset),file=await timedReadStep(input,'range-open',()=>sftp.open(target,OPEN_READ),{offset,bytesRequested:length})
            try{const bytes=await timedReadStep(input,'range-data-read',()=>readSftpPrefix(file,length,signal),{offset,bytesRequested:length}),after=await timedReadStep(input,'range-stat-after',()=>sftp.stat(target),{offset})
                if(before.size!==after.size||String(before.modified)!==String(after.modified))throw new Error(t('远程文件在读取时发生变化，请重新打开'))
                return bytes
            }finally{await timedReadStep(input,'range-close',()=>file.close(),{offset})}
        },
        write,
        writeCli,
        readCli: (input, signal) => read(input, signal, true),
        retrySave:(input,content)=>write(input,content,undefined,true),
        run: (command, signal, options) => transport.run(command, signal, options),
        async validateCommand(command, signal) {
            await guard.resolve('.', false, signal, true)
            for (const target of commandBoundaryTargets(command, root)) {
                await guard.resolve(target.target, target.kind === 'write-target', signal, true)
            }
        },
    }
    // CLI requests never enter SaveConfirmation: no editor state or manual unlock.
    async function writeCli(input:string,content:string,expectedHash?:string,requestSignal?:AbortSignal) {
        const bytes=Buffer.byteLength(content)
        if(bytes>textFileLimit)throw new Error(t('文本文件上限为 100 MiB'))
        const signal=AbortSignal.any([AbortSignal.timeout(30000),...(requestSignal?[requestSignal]:[])])
        const connection=session.ssh
        const check=()=>{
            signal.throwIfAborted()
            if(!session.open||session.ssh!==connection)throw new Error(t('SSH 会话已断开或重连，请刷新目录'))
        }
        let started=false
        priority.active++
        try{
            check()
            await guard.resolve(input,true,signal)
            const sftp=await workspaceSftp()
            check()
            // Large bursts can exhaust some servers' SFTP channel window. Stream larger CLI writes over SSH.
            const version=sftp&&bytes<=2*1024*1024
                ?await saveSftpText(sftp,posix.resolve(root,input),content,expectedHash,signal,()=>{},()=>{started=true},expectedHash!==undefined)
                :await saveRemoteText(transport,root,input,content,expectedHash,signal,()=>{},()=>{started=true})
            check()
            notifyWorkspaceChange(workspace)
            return {content,hash:sftp&&bytes>2*1024*1024&&expectedHash!==undefined?sftpContentHash(content):version}
        }catch(error){
            if(!started)throw error
            // Lost acknowledgements can follow a successful write. Inspect once;
            // never repeat the mutation or leave a persistent editor save lock.
            if(!requestSignal?.aborted&&session.open&&session.ssh===connection){
                try{
                    const current=await read(input,AbortSignal.timeout(5000),expectedHash!==undefined)
                    if(current.content===content.replace(/^\ufeff/,'')){notifyWorkspaceChange(workspace);return current}
                }catch{/* Return the original write failure with recovery guidance. */}
            }
            throw new Error(`CLI_WRITE_UNCONFIRMED: Remote contents may be incomplete. Read the file before retrying. ${String(error)}`,{cause:error})
        }finally{finishForegroundWrite(priority)}
    }
    async function write(input:string, content:string, expectedHash?:string,confirmedRetry=false) {
            checkFileWriteSize('remote',Buffer.byteLength(content))
            return saves.run(saveKey(input),content,async(signal,recordPermissions,started)=>{
              priority.active++
              try {
                const connection=session.ssh
                const check=()=>{
                    signal.throwIfAborted()
                    if(!session.open||session.ssh!==connection)throw new Error(t('SSH 会话已断开或重连，请刷新目录'))
                }
                check()
                const sftp=await workspaceSftp()
                check()
                const version=sftp
                    ?await saveSftpText(sftp,posix.resolve(root,input),content,expectedHash,signal,recordPermissions,started)
                    :await saveRemoteText(transport,root,input,content,expectedHash,signal,recordPermissions,started)
                check()
                notifyWorkspaceChange(workspace)
                return { content, hash: version }
              } finally { finishForegroundWrite(priority) }
            // arw callers that read the file first and provide its hash have
            // explicitly opted into a conflict-checked retry after a lost save.
            },confirmedRetry||expectedHash!==undefined)
    }
    workspaceSessions.set(workspace, session)
    return workspace
}

import { transfer } from '../arw-cli/transfers'
import { sftpCopy } from './sftp-copy'
import { RemotePathGuard } from '../security/remote-path'
import type { DirectoryUpload, FileUpload } from 'tabby-core'
import type { SSHSession } from './ssh-compat'
import type { Workspace } from '../arw-tree/workspace'
import { posix } from 'node:path'

/** Reuse the CLI's streaming transfer and no-overwrite semantics for desktop drops. */
export async function uploadLocalPaths (
    session: SSHSession, workspace: Workspace, paths: string[], destination: string, signal: AbortSignal,
    progress: (path: string) => void = () => undefined,
): Promise<void> {
    signal.throwIfAborted()
    if (!session.open) throw new Error('SSH disconnected')
    const controller = new AbortController()
    const abort = () => controller.abort()
    signal.addEventListener('abort', abort, {once: true})
    session.ref()
    const closed = session.willDestroy$.subscribe(abort)
    try {
        const guard = new RemotePathGuard(workspace.root, (command, signal) => workspace.run(command, signal))
        const target = await guard.resolve(destination, false, controller.signal)
        const copy = sftpCopy(() => session.openSFTP(), guard)
        const invoke = async (_name: string, args: Record<string, unknown>) => {
            // Let cancellation requests clean up even after the operation was aborted.
            return await copy(args, args.action === 'cancel' ? new AbortController().signal : controller.signal) as Record<string, unknown>
        }
        const info = await invoke('remote_upload', {action: 'stat', path: target})
        if (!info.directory) throw new Error('Upload destination is not a directory')
        for (const path of paths) {
            controller.signal.throwIfAborted()
            progress(path)
            await transfer('upload',{source:path,target,recursive:true},invoke)
        }
    } finally {
        closed.unsubscribe()
        signal.removeEventListener('abort', abort)
        session.unref()
    }
}

type UploadItem = FileUpload | DirectoryUpload
const isDirectoryUpload = (item: UploadItem): item is DirectoryUpload =>
    typeof (item as DirectoryUpload).getChildrens === 'function'

/** Streams Tabby upload transfers through the guarded SFTP copy path. */
export async function uploadSftpItems (
    session: SSHSession, workspace: Workspace, inputs: UploadItem[], destination: string, signal: AbortSignal,
    progress: (name: string) => void = () => undefined,
): Promise<void> {
    signal.throwIfAborted()
    if (!session.open) throw new Error('SSH disconnected')
    const controller = new AbortController()
    const abort = () => controller.abort()
    signal.addEventListener('abort', abort, {once: true})
    session.ref()
    const closed = session.willDestroy$.subscribe(abort)
    const files: FileUpload[] = []
    const collect = (item: UploadItem): void => {
        if (isDirectoryUpload(item)) {
            for (const child of item.getChildrens()) collect(child)
        } else files.push(item)
    }
    inputs.forEach(collect)
    const copyController = AbortSignal.any([signal, controller.signal])
    const cancelTransfers = () => files.forEach(file => file.cancel())
    copyController.addEventListener('abort', cancelTransfers, {once: true})
    try {
        const guard = new RemotePathGuard(workspace.root, (command, currentSignal) => workspace.run(command, currentSignal))
        const target = await guard.resolve(destination, false, copyController)
        const copy = sftpCopy(() => session.openSFTP(), guard)
        const upload = async (item: UploadItem, parent: string): Promise<void> => {
            copyController.throwIfAborted()
            const name = item.getName()
            if (!name || ['.', '..'].includes(name) || /[\\/\x00]/.test(name)) throw new Error('Invalid upload entry name')
            const path = posix.join(parent, name)
            if (isDirectoryUpload(item)) {
                await copy({action: 'mkdir', path}, copyController)
                for (const child of item.getChildrens()) await upload(child, path)
                return
            }
            progress(name)
            let transferId: string | undefined
            let completed = false
            try {
                const opened = await copy({action: 'open-write', path}, copyController) as {transferId: string}
                transferId = opened.transferId
                while (true) {
                    copyController.throwIfAborted()
                    if (item.isCancelled()) throw new Error('Upload cancelled')
                    const chunk = await item.read()
                    if (!chunk.length) break
                    for (let offset = 0; offset < chunk.length; offset += 256 * 1024) {
                        copyController.throwIfAborted()
                        if (item.isCancelled()) throw new Error('Upload cancelled')
                        const part = chunk.subarray(offset, offset + 256 * 1024)
                        await copy({action: 'write', transferId, data: Buffer.from(part).toString('base64')}, copyController)
                    }
                }
                await copy({action: 'close', transferId}, copyController)
                transferId = undefined
                item.close()
                completed = true
            } finally {
                if (transferId) await copy({action: 'cancel', transferId}, new AbortController().signal).catch(() => undefined)
                if (!completed) item.cancel()
            }
        }
        for (const item of inputs) {
            if (isDirectoryUpload(item) && !item.getName()) {
                for (const child of item.getChildrens()) await upload(child, target)
            } else await upload(item, target)
        }
    } finally {
        copyController.removeEventListener('abort', cancelTransfers)
        closed.unsubscribe()
        signal.removeEventListener('abort', abort)
        session.unref()
    }
}

/** Electron 32+ uses webUtils; older hosts expose File.path. */
export function droppedLocalPaths (files: FileList, resolvePath: (file: File) => string): string[] {
    return [...new Set(Array.from(files, file => {
        const path = resolvePath(file)
        if (!path) throw new Error('Cannot resolve the dropped local file path')
        return path
    }))]
}

export class FileConflictError extends Error {
    readonly code='FILE_CONFLICT'
}

export function isFileConflict(error:unknown):boolean {
    return typeof error==='object'&&error!==null&&'code' in error&&error.code==='FILE_CONFLICT'
}


export class FileMissingError extends Error {
    readonly code='FILE_NOT_FOUND'
}
export function isFileMissing(error:unknown):boolean {
    return typeof error==='object'&&error!==null&&'code' in error&&error.code==='FILE_NOT_FOUND'
}

/** Tabby russh exposes SFTP status names in a GenericFailure message. */
export function isMissingRemotePath(error:unknown):boolean {
    const value=error as {code?:unknown;message?:string}|null
    return isFileMissing(error)||value?.code==='ENOENT'||value?.code==='ENOTDIR'||value?.code===2||
        /status_code:\s*NoSuch(?:File|Path)\b|\bno such file\b|\bnot a directory\b/i.test(value?.message??String(error))
}

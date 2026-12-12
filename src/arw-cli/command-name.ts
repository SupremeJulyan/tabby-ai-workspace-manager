/** Return the executable spelling that the active host shell can resolve. */
export function arwCommandName (platform: NodeJS.Platform = process.platform): 'arw'|'arw.cmd' {
    return platform === 'win32' ? 'arw.cmd' : 'arw'
}

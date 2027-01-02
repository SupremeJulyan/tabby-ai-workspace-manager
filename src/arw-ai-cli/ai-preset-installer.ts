import { execFile, type ExecFileOptions } from 'node:child_process'
import { constants } from 'node:fs'
import { access, chmod, lstat, mkdir, mkdtemp, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { t } from '../shared/i18n'
import { shellFamily, type AgentShell } from './shell'

const packages = new Map([
    ['codex', '@openai/codex'],
    ['claude', '@anthropic-ai/claude-code'],
    ['gemini', '@google/gemini-cli'],
    ['opencode', 'opencode-ai'],
    ['copilot', '@github/copilot'],
    ['pi', '@earendil-works/pi-coding-agent'],
])
const windows = process.platform === 'win32'
type RunNpm = (node: string, args: string[], options: ExecFileOptions) => Promise<unknown>

function directories (env: NodeJS.ProcessEnv): string[] {
    const path = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? ''
    return path.split(delimiter).map(entry => entry.replace(/^"(.*)"$/, '$1'))
        .filter(entry => windows ? /^[a-z]:[\\/]/i.test(entry) : isAbsolute(entry))
}

async function executable (file: string): Promise<boolean> {
    try {
        if (!(await stat(file)).isFile()) return false
        await access(file, windows ? constants.F_OK : constants.X_OK)
        return true
    } catch { return false }
}

async function findNpm (paths: string[]): Promise<{ node: string; cli: string }> {
    // npm.cmd is a shell script. Run npm's JS entry point with the host Node instead.
    let node = '', cli = ''
    for (const directory of paths) {
        const binary = join(directory, windows ? 'node.exe' : 'node')
        if (!node && await executable(binary)) node = binary
        if (!cli) {
            const file = windows ? join(directory, 'node_modules', 'npm', 'bin', 'npm-cli.js')
                : await realpath(join(directory, 'npm')).catch(() => '')
            if (basename(file) === 'npm-cli.js' && (await stat(file).catch(() => undefined))?.isFile()) cli = file
        }
        if (node && cli) return { node, cli }
    }
    throw new Error(t('在本机 PATH 中找不到 Node.js 和 npm，请安装后重启 Tabby。'))
}

function managedExecutables (id: string): string[] {
    if (id !== 'claude' && id !== 'opencode') return [join('node_modules', '.bin', windows ? id + '.cmd' : id)]
    // These two npm shims point to placeholders until postinstall runs. Use the shipped
    // native dependency directly, without executing any package lifecycle scripts.
    const platform = windows && id === 'opencode' ? 'windows' : process.platform
    const arch = process.arch
    const musl = process.platform === 'linux' && !(process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header.glibcVersionRuntime
    const libc = musl ? '-musl' : ''
    if (id === 'claude') return [join('node_modules', '@anthropic-ai', `claude-code-${platform}-${arch}${libc}`, windows ? 'claude.exe' : 'claude')]
    return (arch === 'x64' ? ['-baseline', ''] : ['']).map(variant =>
        join('node_modules', `opencode-${platform}-${arch}${variant}${libc}`, 'bin', windows ? 'opencode.exe' : 'opencode'))
}

export class AiPresetInstaller {
    private pending = new Map<string, Promise<string>>()

    constructor (private home = homedir(), private env = process.env, private run: RunNpm = promisify(execFile)) {}

    async prepare (id: string, shell: AgentShell, onInstall: () => boolean): Promise<string | undefined> {
        const packageName = packages.get(id)
        if (!packageName) throw new Error(t('未知的 AI CLI 预设'))
        if (shellFamily(shell) === 'wsl') return undefined
        const paths = [...directories(shell.env ?? {}), ...directories(this.env),
            join(this.home, '.local', 'bin'), join(this.home, '.opencode', 'bin'), join(this.home, '.bun', 'bin')]
        if (windows) paths.push(join(this.env.APPDATA ?? join(this.home, 'AppData', 'Roaming'), 'npm'))
        else paths.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin')
        for (const directory of new Set(paths)) {
            for (const suffix of windows ? ['.exe', '.cmd', '.bat'] : ['']) {
                const file = join(directory, id + suffix)
                if (await executable(file)) return file
            }
        }
        const root = join(this.home, '.tabby-ai-workspace-manager', 'agents')
        const destination = join(root, id)
        const candidates = managedExecutables(id)
        if (await lstat(destination).catch(error => { if (error.code !== 'ENOENT') throw error })) {
            for (const candidate of candidates) {
                const file = join(destination, candidate)
                if (await executable(file)) return file
            }
            throw new Error(t`安装目录已存在，未覆盖：${destination}`)
        }
        if (!onInstall()) return undefined
        const running = this.pending.get(id)
        if (running) return running
        const task = this.install(root, destination, packageName, candidates)
        this.pending.set(id, task)
        try { return await task } finally { this.pending.delete(id) }
    }

    private async install (root: string, destination: string, packageName: string, candidates: string[]): Promise<string> {
        // Profile PATH and environment may locate an existing agent, but must never choose or configure npm.
        const { node, cli } = await findNpm(directories(this.env))
        const env = Object.fromEntries(Object.entries(this.env).filter(([key]) =>
            /^(PATH|HOME|USERPROFILE|SYSTEMROOT|TEMP|TMP|TMPDIR|HTTP_PROXY|HTTPS_PROXY|NO_PROXY)$/i.test(key)))
        await mkdir(root, { recursive: true, mode: 0o700 })
        const stage = await mkdtemp(join(root, '.install-'))
        try {
            await writeFile(join(stage, 'package.json'), '{"private":true}', { flag: 'wx' })
            const args = [cli, 'install', '--prefix', stage, '--no-save', '--no-package-lock', '--ignore-scripts',
                '--no-audit', '--no-fund', '--no-update-notifier', '--include=optional', '--engine-strict',
                '--registry=https://registry.npmjs.org/', '--cache', join(root, 'npm-cache'),
                '--userconfig', join(stage, 'user.npmrc'), '--globalconfig', join(stage, 'global.npmrc'), packageName]
            try {
                await this.run(node, args, { cwd: stage, env, shell: false, windowsHide: true, timeout: 300_000 })
            } catch {
                throw new Error(t('npm 安装失败，请检查 Node.js 版本、网络和目录权限后重试。'))
            }
            for (const candidate of candidates) {
                const file = join(stage, candidate)
                if (!windows && (await lstat(file).catch(() => undefined))?.isFile()) await chmod(file, 0o755)
                if (!await executable(file)) continue
                await rename(stage, destination)
                return join(destination, candidate)
            }
            throw new Error(t('安装后未找到可执行文件，请检查平台支持或手动安装。'))
        } finally {
            await rm(stage, { recursive: true, force: true })
        }
    }
}

export const aiPresetInstaller = new AiPresetInstaller()

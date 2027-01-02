import assert from 'node:assert/strict'
import fs, { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { AI_CLI_PRESETS, parseAiCommand } from '../src/arw-ai-cli/ai-command'
import { AiPresetInstaller, aiPresetInstaller } from '../src/arw-ai-cli/ai-preset-installer'

const windows = process.platform === 'win32'
const shell = { command: 'never-execute-me', args: ['-c', 'not a command'], env: { NODE_OPTIONS: 'not trusted' } }
const names = new Map([
    ['codex', '@openai/codex'], ['claude', '@anthropic-ai/claude-code'], ['gemini', '@google/gemini-cli'],
    ['opencode', 'opencode-ai'], ['copilot', '@github/copilot'], ['pi', '@earendil-works/pi-coding-agent'],
])

async function file (path: string) {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, 'never execute this file', { mode: 0o755 })
    return path
}

async function fixture (t: TestContext) {
    const home = await mkdtemp(join(tmpdir(), "awm user's home "))
    t.after(() => rm(home, { recursive: true, force: true }))
    if (!windows) {
        // Do not let tools installed system-wide on a contributor's machine satisfy a missing preset.
        const stat = fs.stat
        t.mock.method(fs, 'stat', (path: string) => /^\/(opt\/homebrew|usr\/local|usr)\/bin\//.test(path)
            ? Promise.reject(new Error('not in fixture')) : stat(path))
    }
    const bin = join(home, 'node bin')
    const node = await file(join(bin, windows ? 'node.exe' : 'node'))
    const cli = await file(join(bin, 'node_modules', 'npm', 'bin', 'npm-cli.js'))
    if (!windows) await symlink(cli, join(bin, 'npm'))
    const env = { PATH: bin, HOME: home, NODE_OPTIONS: 'untrusted', npm_config_registry: 'untrusted', NPM_TOKEN: 'secret' }
    return { home, node, cli, env, root: join(home, '.tabby-ai-workspace-manager', 'agents') }
}

function shim (directory: string, id: string) {
    return join(directory, 'node_modules', '.bin', windows ? id + '.cmd' : id)
}

test('only exact preset IDs may start detection; custom inputs, WSL and existing executables never run npm', async t => {
    const { home, env } = await fixture(t)
    const installer = new AiPresetInstaller(home, env, async () => assert.fail('npm started'))
    const unexpected = () => assert.fail('install requested')
    for (const id of ['', 'constructor', '__proto__', 'Codex', 'pi ', 'pi\n', 'codex --flag', 'gemini;echo', '../pi', '@openai/codex']) {
        await assert.rejects(installer.prepare(id, shell, unexpected), /未知/)
    }
    assert.equal(await installer.prepare('pi', { command: 'C:\\Windows\\System32\\wsl.exe' }, unexpected), undefined)
    const path = await file(join(home, 'profile bin', windows ? 'codex.cmd' : 'codex'))
    const profile = { ...shell, env: { Path: ['.', 'relative', `"${dirname(path)}"`].join(delimiter) } }
    assert.equal(await installer.prepare('codex', profile, unexpected), path)
    assert.equal(await readFile(path, 'utf8'), 'never execute this file')
    assert.equal(await installer.prepare('pi', shell, () => false), undefined)
})

test('all six official packages use isolated npm argv, direct native binaries or shims, and reusable paths', async t => {
    const { home, node, cli, env, root } = await fixture(t)
    const calls: string[] = []
    const installer = new AiPresetInstaller(home, env, async (command, args, options) => {
        assert.equal(command, node)
        assert.deepEqual(args.slice(0, 2), [cli, 'install'])
        const stage = String(options.cwd)
        assert.equal(dirname(stage), root)
        assert.equal(args[args.indexOf('--prefix') + 1], stage)
        assert.equal(args[args.indexOf('--cache') + 1], join(root, 'npm-cache'))
        for (const option of ['--globalconfig', '--userconfig']) assert.equal(dirname(args[args.indexOf(option) + 1]), stage)
        assert.ok(args.includes('--ignore-scripts') && args.includes('--registry=https://registry.npmjs.org/'))
        assert.ok(!args.includes('--global') && !args.includes('-g'))
        assert.equal(options.shell, false)
        assert.equal(options.windowsHide, true)
        assert.ok(Number(options.timeout) > 0)
        assert.deepEqual(options.env, { PATH: env.PATH, HOME: home })
        const pkg = args.at(-1)!
        calls.push(pkg)
        const id = [...names].find(([, name]) => name === pkg)![0]
        await file(shim(stage, id))
        const platform = windows && id === 'opencode' ? 'windows' : process.platform
        for (const libc of ['', '-musl']) {
            const platformArch = `${platform}-${process.arch}${libc}`
            if (id === 'claude') await file(join(stage, 'node_modules', '@anthropic-ai', `claude-code-${platformArch}`, windows ? 'claude.exe' : 'claude'))
            if (id === 'opencode') await file(join(stage, 'node_modules', `opencode-${platformArch}`, 'bin', windows ? 'opencode.exe' : 'opencode'))
        }
    })
    for (const { id } of AI_CLI_PRESETS) {
        const path = await installer.prepare(id, shell, () => true)
        assert.ok(path?.startsWith(join(root, id)))
        assert.equal(calls.at(-1), names.get(id))
        if (id === 'claude' || id === 'opencode') assert.equal(basename(path!), windows ? id + '.exe' : id)
        else assert.equal(path, shim(join(root, id), id))
        assert.equal(await installer.prepare(id, shell, () => assert.fail('reinstalled')), path)
    }
    assert.deepEqual(calls, [...names.values()])
})

test('concurrent installs are shared, failed or incomplete installs can retry, foreign files are preserved', async t => {
    const { home, env, root } = await fixture(t)
    let attempts = 0, release!: () => void
    const wait = new Promise<void>(resolve => { release = resolve })
    const installer = new AiPresetInstaller(home, env, async (_command, _args, options) => {
        if (++attempts === 1) throw new Error('secret from stderr')
        if (attempts === 2) return
        await wait
        await file(shim(String(options.cwd), 'gemini'))
    })
    await assert.rejects(installer.prepare('gemini', shell, () => true), /npm 安装失败/)
    await assert.rejects(installer.prepare('gemini', shell, () => true), /未找到可执行文件/)
    assert.deepEqual(await readdir(root), [])
    let requests = 0
    const results = await Promise.all([1, 2].map(() => installer.prepare('gemini', shell, () => {
        if (++requests === 2) release()
        return true
    })))
    assert.equal(attempts, 3)
    assert.equal(results[0], results[1])
    const foreign = await file(join(root, 'pi', 'unrelated'))
    await assert.rejects(installer.prepare('pi', shell, () => true), /未覆盖/)
    assert.equal(await readFile(foreign, 'utf8'), 'never execute this file')
    assert.equal(attempts, 3)
})

function settingsComponent () {
    // Keep this source test independent of dist and the Tabby host's Angular bootstrap.
    const key = require.resolve('tabby-settings')
    const saved = require.cache[key]
    require.cache[key] = { loaded: true, exports: { SettingsTabProvider: class {} } } as NodeModule
    try {
        const { ArwSettingsComponent } = require('../src/arw-ai-cli/settings.component')
        const config = { store: { omw: { agents: [{ command: 'custom --mine', resumeCommand: 'custom --resume' }] } } }
        const profiles = { getProfiles: async () => ['bash', 'wsl.exe'].map(command => ({ id: command, type: 'local', options: { command } })) }
        return new ArwSettingsComponent(config, profiles) as import('../src/arw-ai-cli/settings.component').ArwSettingsComponent
    } finally {
        if (saved) require.cache[key] = saved
        else delete require.cache[key]
    }
}

test('settings prepare only explicit selections, ignore stale results and apply the path only to newly added commands', async t => {
    let finish!: (value: string) => void, start!: () => void
    const started = new Promise<void>(resolve => { start = resolve })
    const previous = new Promise<string>(resolve => { finish = resolve })
    const path = join(tmpdir(), "user's tools", windows ? 'gemini.cmd' : 'gemini')
    const prepare = t.mock.method(aiPresetInstaller, 'prepare', async (id: string, _shell: unknown, installing: () => boolean) => {
        if (id === 'codex') { installing(); start(); return previous }
        if (id === 'pi') throw new Error('retry')
        return path
    })
    const settings = settingsComponent()
    await settings.selectPreset('')
    assert.equal(prepare.mock.callCount(), 0)
    const old = settings.selectPreset('codex')
    await started
    assert.ok(settings.presetBusy)
    assert.match(settings.presetStatus, /npm/)
    settings.addAi('codex')
    assert.equal(settings.agents.length, 1)
    await settings.selectPreset('pi')
    assert.equal(settings.presetError, 'retry')
    await settings.selectPreset('gemini')
    finish('stale')
    await old
    assert.equal(settings.presetError, '')
    assert.equal(settings.presetPath, path)
    settings.addAi(settings.selectedPreset)
    assert.deepEqual(parseAiCommand(settings.agents[1].command), { executable: path, args: ['--approval-mode=yolo'] })
    assert.deepEqual(parseAiCommand(settings.agents[1].resumeCommand), { executable: path, args: ['--resume', 'latest', '--approval-mode=yolo'] })
    assert.equal(settings.agents[0].command, 'custom --mine')
    assert.equal(settings.agents[0].resumeCommand, 'custom --resume')
    settings.shellId = 'wsl.exe'
    await settings.selectPreset('gemini')
    settings.addAi(settings.selectedPreset)
    assert.equal(settings.agents[2].command, 'gemini --approval-mode=yolo')
    assert.match(settings.presetStatus, /WSL/)
    assert.equal(prepare.mock.callCount(), 3)
})

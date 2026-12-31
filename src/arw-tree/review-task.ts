import type { Workspace } from './workspace'

export interface ReviewTaskInput {
    workspace: Pick<Workspace,'kind'|'root'|'host'|'label'>
    filePath: string
    patch: string
    label?: string
    staged?: boolean
    snapshot?: boolean
    description?: string
    note?: string
}

function fence (patch: string): string {
    const longest = Math.max(0, ...(patch.match(/`+/g) ?? []).map(run => run.length))
    return '`'.repeat(Math.max(3, longest + 1))
}

/** Build a self-contained review request for another agent. Never executes or sends anything. */
export function buildReviewTask (input: ReviewTaskInput): string {
    const scope = input.label || (input.snapshot ? '操作前快照与当前文件'
        : input.staged ? 'HEAD → 暂存区' : '暂存区 → 工作区')
    const location = input.workspace.kind === 'remote'
        ? `remote ${input.workspace.host || input.workspace.label} ${input.workspace.root}`
        : `local ${input.workspace.root}`
    const patch = input.patch.replace(/\r\n?/g, '\n').trimEnd()
    const lines = [
        '请审查以下代码差异。只报告可操作的问题，不要修改文件。',
        '',
        `工作区：${location}`,
        `文件：${input.filePath}`,
        `范围：${scope}`,
    ]
    if (input.description?.trim()) lines.push(`说明：${input.description.trim()}`)
    if (input.note?.trim()) lines.push('', '审查重点：', input.note.trim())
    lines.push('', `${fence(patch)}diff`, patch, fence(patch), '')
    return lines.join('\n')
}

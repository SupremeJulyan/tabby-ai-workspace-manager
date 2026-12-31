import test from 'node:test'
import assert from 'node:assert/strict'
import { buildReviewTask } from '../src/arw-tree/review-task'

test('review task includes workspace, file, scope, notes and a safe diff fence',()=>{
    const task=buildReviewTask({
        workspace:{kind:'local',root:'/project',host:'',label:'local->project'},
        filePath:'src/app.ts',patch:'@@ -1 +1 @@\n-old\n+new\n```inside\n',
        label:'暂存区 → 工作区',note:'检查错误处理',description:'当前改动',
    })
    assert.match(task,/工作区：local \/project/)
    assert.match(task,/文件：src\/app\.ts/)
    assert.match(task,/范围：暂存区 → 工作区/)
    assert.match(task,/说明：当前改动/)
    assert.match(task,/审查重点：\n检查错误处理/)
    assert.match(task,/````diff\n@@ -1 \+1 @@\n-old\n\+new\n```inside\n````/)
})

test('review task preserves final hunk whitespace and adds only the necessary fence newline',()=>{
    const workspace={kind:'local' as const,root:'/project',host:'',label:'local'}
    for(const tail of ['+hello   \n','+\t','+   \r\n',' context\n \n','+x\n\n']){
        const patch='@@ -1 +1 @@\n-old\n'+tail
        const task=buildReviewTask({workspace,filePath:'a',patch})
        const expected=patch.replace(/\r\n/g,'\n')+(patch.endsWith('\n')?'':'\n')
        assert.ok(task.endsWith('```diff\n'+expected+'```\n'))
    }
})

test('review task handles more backtick runs than the argument limit',()=>{
    const patch='+'+'`x'.repeat(150000)+'`````\n'
    const task=buildReviewTask({workspace:{kind:'local',root:'/project',host:'',label:'local'},filePath:'a',patch})
    assert.ok(task.endsWith('``````diff\n'+patch+'``````\n'))
})

test('review task derives the comparison scope and identifies remote hosts',()=>{
    const remote=buildReviewTask({workspace:{kind:'remote',root:'/srv/project',host:'alice@host:2222',label:'host'},filePath:'README.md',patch:'+x',staged:true})
    assert.match(remote,/工作区：remote alice@host:2222 \/srv\/project/)
    assert.match(remote,/范围：HEAD → 暂存区/)
    const snapshot=buildReviewTask({workspace:{kind:'local',root:'/project',host:'',label:'local'},filePath:'a',patch:'+x',snapshot:true})
    assert.match(snapshot,/范围：操作前快照与当前文件/)
})

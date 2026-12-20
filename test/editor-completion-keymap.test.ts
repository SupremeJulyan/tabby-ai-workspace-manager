import test from 'node:test'
import assert from 'node:assert/strict'
import { runScopeHandlers } from '@codemirror/view'
import { Window } from 'happy-dom'
import { CodeEditor } from '../src/arw-tree/editor/code-editor'

test('editor does not bind Ctrl+Space to explicit completion',()=>{
    const window=new Window(),previous=globalThis.document,previousWindow=(globalThis as any).window,
        previousObserver=(globalThis as any).MutationObserver
    globalThis.document=window.document as any
    ;(globalThis as any).window=window
    ;(globalThis as any).MutationObserver=window.MutationObserver
    const parent=window.document.createElement('div')
    window.document.body.append(parent)
    const model:any={editorText:'',editorLocked:false,softWrap:false,largeTextFile:false,
        workspace:{kind:'local',root:'/project'},filePath:'note.txt',
        onEdit(){},onCaret(){},openLineJump(){},async save(){}}
    let editor:CodeEditor|undefined
    try{
        editor=new CodeEditor(parent,model,'note.txt')
        const event=new window.KeyboardEvent('keydown',{key:' ',ctrlKey:true})
        assert.equal(runScopeHandlers(editor.view,event,'editor'),false)
    }finally{
        editor?.destroy()
        globalThis.document=previous
        ;(globalThis as any).window=previousWindow
        ;(globalThis as any).MutationObserver=previousObserver
        void window.happyDOM.close()
    }
})

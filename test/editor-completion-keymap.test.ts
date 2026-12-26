import test from 'node:test'
import assert from 'node:assert/strict'
import { runScopeHandlers } from '@codemirror/view'
import { Window } from 'happy-dom'
import { CodeEditor } from '../src/arw-tree/editor/code-editor'

test('editor routes find and replace before default bindings and leaves Ctrl+Space alone',()=>{
    const window=new Window(),previous=globalThis.document,previousWindow=(globalThis as any).window,
        previousObserver=(globalThis as any).MutationObserver
    globalThis.document=window.document as any
    ;(globalThis as any).window=window
    ;(globalThis as any).MutationObserver=window.MutationObserver
    const parent=window.document.createElement('div')
    window.document.body.append(parent)
    const searches:boolean[]=[]
    const model:any={editorText:'',editorLocked:false,softWrap:false,largeTextFile:false,
        workspace:{kind:'local',root:'/project'},filePath:'note.txt',
        onEdit(){},onCaret(){},openSearch(replace:boolean){searches.push(replace)},openLineJump(){},async save(){}}
    let editor:CodeEditor|undefined
    try{
        editor=new CodeEditor(parent,model,'note.txt')
        const event=new window.KeyboardEvent('keydown',{key:' ',ctrlKey:true})
        assert.equal(runScopeHandlers(editor.view,event,'editor'),false)
        for(const key of ['f','h']){
            const shortcut=new window.KeyboardEvent('keydown',{key,ctrlKey:true})
            assert.equal(runScopeHandlers(editor.view,shortcut,'editor'),true)
        }
        assert.deepEqual(searches,[false,true])
    }finally{
        editor?.destroy()
        globalThis.document=previous
        ;(globalThis as any).window=previousWindow
        ;(globalThis as any).MutationObserver=previousObserver
        void window.happyDOM.close()
    }
})

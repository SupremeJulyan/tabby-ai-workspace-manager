import { Compartment, EditorState, Prec, type Extension } from '@codemirror/state'
import { EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, keymap,
    lineNumbers, rectangularSelection, crosshairCursor, highlightSpecialChars } from '@codemirror/view'
import { addCursorAbove, addCursorBelow, defaultKeymap, history, historyKeymap, indentWithTab, insertTab } from '@codemirror/commands'
import { bracketMatching, foldGutter, foldKeymap, indentOnInput, syntaxHighlighting, HighlightStyle } from '@codemirror/language'
import { acceptCompletion, autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete'
import { selectNextOccurrence, highlightSelectionMatches } from '@codemirror/search'
import { tags } from '@lezer/highlight'
import { languageExtensions, extraData } from './languages'
import { documentWords, workspaceWords, workspacePaths, type CompletionDocument } from './completion'

export interface EditorDocument extends CompletionDocument {
    editorText:string
    editorLocked:boolean
    softWrap:boolean
    largeTextFile:boolean
    onEdit(text:string):void
    onCaret(line:number,column:number,count:number):void
    openSearch(replace:boolean):void
    openLineJump():void
    save():Promise<void>
}

export const codeEditorSelectionStyle={
    backgroundColor:'var(--arw-selection,#88888888)',
    color:'var(--theme-fg,currentColor)'
}

const theme=EditorView.theme({
    '&':{height:'100%',width:'100%',color:'inherit',backgroundColor:'transparent',fontSize:'var(--arw-font-size,14px)'},
    '&.cm-focused':{outline:'none'},
    '.cm-scroller':{fontFamily:'var(--arw-font-family,monospace)',lineHeight:'1.65',overflow:'auto'},
    '.cm-content':{padding:'8px 0',caretColor:'currentColor'},
    '.cm-line':{padding:'0 10px'},
    '.cm-cursor':{borderLeftColor:'var(--theme-fg,currentColor)'},
    '.cm-gutters':{backgroundColor:'var(--theme-bg,#202124)',color:'var(--diff-muted)',borderRight:'1px solid var(--diff-border)'},
    '.cm-activeLine,.cm-activeLineGutter':{backgroundColor:'#73a9ed12'},
    // Match CodeMirror's focused selector. drawSelection hides native selection.
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, & .cm-selectionLayer .cm-selectionBackground':codeEditorSelectionStyle,
    '.cm-matchingBracket,.cm-selectionMatch':{backgroundColor:'#73a9ed44'},
    '.cm-tooltip':{backgroundColor:'var(--theme-bg,#202124)',color:'var(--theme-fg,#ddd)',border:'1px solid var(--diff-border)',borderRadius:'5px',boxShadow:'0 4px 14px #0003'},
    '.cm-tooltip-autocomplete > ul':{fontFamily:'var(--arw-font-family,monospace)',maxHeight:'14em'},
    '.cm-tooltip-autocomplete > ul > li':{padding:'3px 10px'},
    '.cm-tooltip-autocomplete > ul > li[aria-selected]':{backgroundColor:'#3069a5',color:'#fff'},
    '.cm-completionMatchedText':{fontWeight:'bold',textDecoration:'none'},
    '.cm-completionDetail':{opacity:'.75'},
    '.cm-foldPlaceholder':{backgroundColor:'#73a9ed22',color:'inherit',border:'none'},
})
const colors=HighlightStyle.define([
    {tag:[tags.keyword,tags.modifier,tags.controlKeyword],color:'#c678dd'},
    {tag:[tags.string,tags.regexp,tags.attributeValue],color:'#78b77c'},
    {tag:[tags.comment,tags.meta],color:'#8492a6',fontStyle:'italic'},
    {tag:[tags.number,tags.bool,tags.null,tags.atom],color:'#da9658'},
    {tag:[tags.function(tags.variableName),tags.function(tags.propertyName),tags.tagName,tags.heading,tags.link],color:'#529ee5'},
    {tag:[tags.typeName,tags.className,tags.attributeName],color:'#39aaa5'},
    {tag:[tags.propertyName,tags.definition(tags.variableName)],color:'#da8084'},
    {tag:tags.strong,fontWeight:'bold'}, {tag:tags.emphasis,fontStyle:'italic'},
    {tag:tags.invalid,textDecoration:'underline wavy #e87764'},
])
const editorCompletionKeymap=completionKeymap.filter(binding=>binding.key!=='Ctrl-Space')

export class CodeEditor {
    readonly view:EditorView
    private readonly access=new Compartment()
    private readonly wrapping=new Compartment()
    private text:string
    private locked:boolean
    private wrap:boolean
    private large:boolean

    constructor(parent:HTMLElement,private model:EditorDocument,private label:string) {
        this.text=model.editorText
        this.locked=model.editorLocked
        this.wrap=model.softWrap
        this.large=model.largeTextFile
        this.view=new EditorView({parent,state:this.state()})
    }

    private accessExtensions():Extension {
        return [EditorState.readOnly.of(this.locked),EditorView.editable.of(!this.locked),
            EditorView.contentAttributes.of(this.locked?{tabindex:'0','aria-readonly':'true'}:{}),
            this.locked||this.large?[]:[
                autocompletion({defaultKeymap:false,activateOnTypingDelay:100,interactionDelay:0,activateOnCompletion:item=>item.type==='folder'}),
                Prec.highest(keymap.of(editorCompletionKeymap)),
                extraData(documentWords), extraData(workspaceWords(this.model)), extraData(workspacePaths(this.model)),
                closeBrackets(), keymap.of(closeBracketsKeymap),
            ]]
    }

    private state():EditorState {
        const model=this.model
        return EditorState.create({doc:this.text,extensions:[
            theme,lineNumbers(),history(),drawSelection(),highlightActiveLineGutter(),highlightActiveLine(),
            EditorState.tabSize.of(4),EditorState.allowMultipleSelections.of(true),
            EditorView.contentAttributes.of({'aria-label':this.label,spellcheck:'false',autocapitalize:'off'}),
            this.access.of(this.accessExtensions()),this.wrapping.of(this.wrap?EditorView.lineWrapping:[]),
            this.large?[]:[languageExtensions(model.filePath,this.text),syntaxHighlighting(colors),
                bracketMatching(),foldGutter(),indentOnInput(),highlightSelectionMatches(),highlightSpecialChars(),
                rectangularSelection(),crosshairCursor()],
            Prec.highest(keymap.of([
                {key:'Mod-f',run:()=>{model.openSearch(false);return true}},
                {key:'Mod-h',run:()=>{model.openSearch(true);return true}},
                {key:'Mod-s',run:()=>{void model.save();return true}},
                {key:'Mod-g',run:()=>{model.openLineJump();return true}},
                {key:'Mod-d',run:selectNextOccurrence},
                {key:'Alt-Shift-ArrowUp',run:addCursorAbove},
                {key:'Alt-Shift-ArrowDown',run:addCursorBelow},
                {key:'Tab',run:acceptCompletion},
            ].map(binding=>({...binding,stopPropagation:true})))),
            keymap.of([...defaultKeymap,...historyKeymap,...foldKeymap,
                {key:'Tab',run:view=>view.state.selection.ranges.every(range=>range.empty) && insertTab(view)},indentWithTab]),
            EditorView.updateListener.of(update=>{
                if(update.docChanged){
                    this.text=update.state.doc.toString()
                    model.onEdit(this.text)
                }
                if(update.selectionSet||update.docChanged){
                    const {selection,doc}=update.state,head=selection.main.head,line=doc.lineAt(head)
                    model.onCaret(line.number,head-line.from+1,selection.ranges.length)
                }
            }),
        ]})
    }

    // Only external reloads reset undo history. Saving or toggling preview keeps the same state.
    sync():void {
        const model=this.model
        if(this.text!==model.editorText || this.large!==model.largeTextFile){
            this.text=model.editorText
            this.large=model.largeTextFile
            this.view.setState(this.state())
        }
        const effects=[]
        if(this.locked!==model.editorLocked){
            this.locked=model.editorLocked
            effects.push(this.access.reconfigure(this.accessExtensions()))
        }
        if(this.wrap!==model.softWrap){
            this.wrap=model.softWrap
            effects.push(this.wrapping.reconfigure(this.wrap?EditorView.lineWrapping:[]))
        }
        if(effects.length){
            // Chromium can blur a focused contenteditable when it changes editability.
            const focused=this.view.hasFocus
            this.view.dispatch({effects})
            if(focused && !this.view.hasFocus)this.view.focus()
        }
    }

    get value():string{return this.text}
    get selectionStart():number{return this.view.state.selection.main.from}
    get selectionEnd():number{return this.view.state.selection.main.to}
    focus():void{this.view.focus()}
    jumpToLine(number:number):void {
        const doc=this.view.state.doc
        const offset=doc.line(Math.min(doc.lines,number)).from
        this.selectRange(offset,offset)
        this.focus()
    }
    selectRange(from:number,to:number):void {
        // Search can be refreshed immediately after a file reload, before Angular's view check.
        this.sync()
        this.view.dispatch({selection:{anchor:from,head:to},effects:EditorView.scrollIntoView(from,{y:'center'})})
    }
    replace(text:string):void {
        if(!this.locked)this.view.dispatch({changes:{from:0,to:this.view.state.doc.length,insert:text},userEvent:'input.replace'})
    }
    destroy():void {this.view.destroy()}
}

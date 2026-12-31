import type { CodeEditor } from './editor/code-editor'
import { optionalSftp } from '../adapters/optional-sftp'
import { checkFileReadSize, checkFileWriteSize, fileWriteLimit } from '../shared/file-size-policy'
import { posix } from 'node:path'
import { shellQuote } from '../shared/shell-quote'
import { FileSessionPool } from '../services/file-session-pool'
import { remoteWorkspace, remoteWorkspaceSession } from '../adapters/remote-workspace'
import { isSshTab } from '../adapters/ssh-compat'
import { isBinaryFileError } from '../shared/binary-file'
import { filePaneReleaseDelayMs, type PaneLayout } from '../shared/pane-layout'
import { t } from '../shared/i18n'
import { AfterViewChecked, AfterViewInit, ChangeDetectorRef, Component, Injector, NgZone, ElementRef, HostListener, ViewChild } from '@angular/core'
import { AppService, BaseTabComponent, NotificationsService, PlatformService, type GetRecoveryTokenOptions, type RecoveryToken } from 'tabby-core'
import { Workspace } from './workspace'
import { parseDiff, DiffModel, DiffHunk } from './git/diff-model'
import { EDITOR_TEMPLATE, EDITOR_STYLES } from './editor.view'
import { registerOpenedWorkspaceFile } from '../services/opened-files.service'
import { fileWorkspaceToken, resolveFileWorkspace } from './file-recovery'
import { TextSearch, type FindState } from './text-search'
import { logFileRecovery } from '../services/file-recovery-log'
import { addFileCloseButton } from '../arw-ai-cli/close-button'
import { isFileConflict, isFileMissing, isMissingRemotePath } from '../shared/file-conflict'
import { previewKind, renderMarkdown, markdownImages, relativePreviewAsset, imageMime, parseCsv, detectDelimiter, type CsvPreview } from './preview/model'
import { buildReviewTask } from './review-task'
import { focusAiPane } from '../shared/activate-workspace-panes'
import { WorkspaceRegistry } from '../services/workspace-registry.service'
import type { AiSession } from '../arw-ai-cli/ai-sessions'

class ReadRestarted extends Error {}

// A single SSH reconnect can wake all the open editors at once.
const reconnectQueues=new WeakMap<object,{active:number;pending:Array<()=>void>}>()
async function queueReconnect(session:object,task:()=>Promise<void>):Promise<void>{
    let queue=reconnectQueues.get(session)
    if(!queue){queue={active:0,pending:[]};reconnectQueues.set(session,queue)}
    if(queue.active>=3)await new Promise<void>(resolve=>queue!.pending.push(resolve))
    else queue.active++
    try{await task()}
    finally{
        const next=queue.pending.shift()
        if(next)next()
        else queue.active--
    }
}

@Component({
    selector: 'arw-editor',
    template: EDITOR_TEMPLATE,
    styles: [EDITOR_STYLES],
})
export class ArwEditorComponent extends BaseTabComponent implements AfterViewInit, AfterViewChecked {
    readonly arwFilePane=true
    diffActivityId?:number
    get arwWorkspaceIdentity(){return this.workspace&&fileWorkspaceToken(this.workspace)}
    arwPaneLayout:PaneLayout='stacked'
    workspace!: Workspace
    filePath = ''
    content = ''
    original = ''
    hash?: string
    readonly = false
    largeTextReadOnly=false
    get editLimitMiB():number{return fileWriteLimit(this.workspace?.kind??'local')/(1024*1024)}
    viewOnly=false
    renderOnOpen=false
    initialContent?: string
    diffPatch?: string
    diffLabel?: string
    diffSnapshot?: boolean
    diffDescription?: string
    diffStaged = false
    diff?: DiffModel
    diffMode: 'split'|'unified' = 'split'
    reviewNote = ''
    reviewTarget = ''
    activeHunk = -1
    loading = true
    saving = false
    error = ''
    largeTextFile=false
    softWrap=false
    lineEnding:'LF'|'CRLF'='LF'
    textEncoding:'UTF-8'|'UTF-8 BOM'='UTF-8'
    private savedLineEnding:'LF'|'CRLF'='LF'
    private savedTextEncoding:'UTF-8'|'UTF-8 BOM'='UTF-8'
    private editorTextSource?:string
    private editorTextValue=''
    private lineCountSource?:string
    private lineCountValue=1
    get editorText():string{
        if(this.editorTextSource!==this.content){this.editorTextSource=this.content;this.editorTextValue=this.content.replace(/\r\n?/g,'\n')}
        return this.editorTextValue
    }
    set editorText(value:string){this.content=value}
    get lineCount():number{
        if(this.lineCountSource!==this.content){
            this.lineCountSource=this.content
            let count=1
            for(let index=0;index<this.content.length;index++)if(this.content.charCodeAt(index)===10)count++
            this.lineCountValue=count
        }
        return this.lineCountValue
    }
    caretLine=1
    caretColumn=1
    lineJumpVisible=false
    lineJumpInput='1'
    multiCursorCount=0
    @ViewChild('lineJumpInputElement') lineJumpInputElement?:ElementRef<HTMLInputElement>
    private async readFile():Promise<void>{
        let attempt=0
        while(true){
            try{await this.readFileOnce();return}
            catch(error){
                if(attempt>=3||!this.isRemoteReadRace(error)||this.dirty||this.recoveryController.signal.aborted)throw error
                logFileRecovery('editor-read-retry',{filePath:this.filePath,workspace:fileWorkspaceToken(this.workspace),attempt:++attempt,error:String(error)})
                this.content='';this.original=''
                await new Promise(resolve=>setTimeout(resolve,Math.min(50*attempt,500)))
            }
        }
    }
    private isRemoteReadRace(error:unknown):boolean{
        if(this.workspace?.kind!=='remote')return false
        const message=String(error)
        return message.includes('在读取时发生变化')||message.includes('已在外部修改，无法合并尚未加载的内容')
    }
    private async refreshAfterReadRace():Promise<never>{
        logFileRecovery('editor-read-restart',{filePath:this.filePath,workspace:fileWorkspaceToken(this.workspace),reason:'remote-file-changed'})
        this.content='';this.original='';this.error=''
        await this.readFile()
        this.original=this.content
        if(this.search.visible)this.search.changed()
        throw new ReadRestarted()
    }
    private async readFileOnce():Promise<void> {
        const signal=this.recoveryController.signal
        const readStarted=performance.now(),logStep=(stage:string,started:number,details:Record<string,unknown>={})=>logFileRecovery('editor-file-read-step',{
            stage,filePath:this.filePath,workspace:fileWorkspaceToken(this.workspace),durationMs:Math.round((performance.now()-started)*100)/100,...details,
        })
        let size=0,outcome='ready'
        try {
            let stepStarted=performance.now()
            size=await this.workspace.fileSize?.(this.filePath,signal)??0
            logStep('file-size-complete',stepStarted,{size})
            checkFileReadSize(this.workspace.kind,size)
            this.largeTextFile=size>=1024*1024
            if(this.largeTextFile)this.softWrap=false
            this.largeTextReadOnly=size>fileWriteLimit(this.workspace.kind)
            this.readonly=this.largeTextReadOnly
            stepStarted=performance.now()
            const file=await this.workspace.read(this.filePath,this.recoveryController.signal)
            logStep('full-file-read-complete',stepStarted,{characters:file.content.length})
            stepStarted=performance.now()
            this.setTextFormat(file.content)
            this.content=file.content.replace(/\r\n?/g,'\n');this.hash=file.hash
            logStep('full-content-ready',stepStarted,{characters:this.content.length})
        }catch(error){
            outcome='error'
            if(isBinaryFileError(error))throw new Error(t('暂不支持二进制文件'))
            throw error
        }finally{
            logFileRecovery('editor-file-read-complete',{filePath:this.filePath,workspace:fileWorkspaceToken(this.workspace),durationMs:Math.round((performance.now()-readStarted)*100)/100,size,outcome,mode:'full'})
        }
        this.savedLineEnding=this.lineEnding;this.savedTextEncoding=this.textEncoding
    }
    private setTextFormat(sample:string):void{
        this.textEncoding=sample.charCodeAt(0)===0xfeff?'UTF-8 BOM':'UTF-8'
        let crlf=0,lf=0
        for(let index=0;index<sample.length;index++)if(sample.charCodeAt(index)===10){
            if(index>0&&sample.charCodeAt(index-1)===13)crlf++
            else lf++
        }
        this.lineEnding=crlf>lf?'CRLF':'LF'
    }
    private code?:CodeEditor
    private readonly zone:NgZone
    private readonly detector:ChangeDetectorRef
    private viewReady=false
    private render():void {
        // Node file I/O may finish outside Angular's zone.
        // Attach CodeMirror listeners inside the zone so typing also updates the toolbar.
        if(this.viewReady && !this.recoveryController.signal.aborted){
            this.zone.run(()=>this.detector.detectChanges())
        }
    }
    get editorLocked():boolean {
        return this.readonly || this.viewOnly || this.loading || this.saving || this.reconnecting
    }
    @ViewChild('codeHost') set codeHost(host:ElementRef<HTMLElement>|undefined) {
        // Angular can refresh the query when the search bar toggles without replacing the host.
        if(host && this.code?.view.dom.parentElement===host.nativeElement)return
        this.code?.destroy()
        this.code=undefined
        if(host){
            // Keep editor modules out of Tabby's initial plugin activation.
            const { CodeEditor }=require('./editor/code-editor') as typeof import('./editor/code-editor')
            this.code=new CodeEditor(host.nativeElement,this,t('文件内容'))
        }
    }
    private focusAfterPreview=false
    ngAfterViewChecked():void {
        this.code?.sync()
        if(this.focusAfterPreview && this.code){
            this.focusAfterPreview=false
            this.code.focus()
        }
    }
    onEdit(text:string):void {
        // CodeMirror already normalizes line endings.
        this.editorTextSource=this.editorTextValue=this.content=text
        if(this.search.visible)this.search.changed(0,false)
    }
    onCaret(line:number,column:number,count:number):void {
        this.caretLine=line
        this.caretColumn=column
        this.multiCursorCount=count
        if(!this.lineJumpVisible)this.lineJumpInput=String(line)
    }
    private formattedText(text:string):string{
        const normalized=text.replace(/\r\n?/g,'\n'),eol=this.lineEnding==='CRLF'?'\r\n':'\n'
        return (this.textEncoding==='UTF-8 BOM'?'\ufeff':'')+normalized.replace(/\n/g,eol)
    }
    private displayText(text:string):string{return text.replace(/^\ufeff/,'')}
    markdownPreview=false
    markdown=''
    markdownError=''
    private markdownVersion=0
    private platform: PlatformService
    private app: AppService
    private notifications: NotificationsService
    private removePaneHeader?:()=>void
    private unregisterFile?:()=>void
    private sshReadVersion=0
    private sshReconnectSubscriptions:Array<{unsubscribe():void}>=[]
    private sshReconnectTimers=new Map<object,ReturnType<typeof setTimeout>>()
    private recoveryController=new AbortController()
    private reconnectPool?:FileSessionPool
    reconnecting=false
    get canReconnect():boolean {return this.workspace?.kind==='remote'&&!this.isDiff&&this.initialContent===undefined}
    recoveredEdit?:{content:string;original:string;hash?:string}
    initialFind?:FindState
    @ViewChild('findInput') findInput?:ElementRef<HTMLInputElement>
    readonly search=new TextSearch(()=>this.editorText,text=>{if(this.code)this.code.replace(text);else this.editorText=text},()=>this.code,
        ()=>this.findInput?.nativeElement,()=>!this.readonly&&!this.viewOnly&&!this.loading&&!this.saving&&!this.reconnecting&&!this.isDiff&&!this.saveIssue,
        ()=>this.clearRenderedPreview())
    @HostListener('keydown',['$event']) searchKey(event:KeyboardEvent):void {
        if(this.isDiff)return
        if(event.defaultPrevented)return
        // Host listeners run outside the Angular zone, so the search panel needs an explicit change detection pass.
        this.zone.run(()=>this.search.key(event))
        if(event.defaultPrevented)this.render()
    }
    openSearch(replace:boolean):void{this.search.open(replace);this.render()}
    openLineJump():void{this.lineJumpVisible=true;this.render();setTimeout(()=>this.lineJumpInputElement?.nativeElement.focus(),0)}
    async jumpToLine():Promise<void>{
        const target=Math.max(1,Math.floor(Number(this.lineJumpInput)||1));this.lineJumpVisible=false
        if(this.loading||this.saving)return
        this.code?.jumpToLine(target)
    }
    private registry?: WorkspaceRegistry
    private sessionSubscription?: {unsubscribe():void}
    constructor (private injector: Injector) {
        super(injector)
        this.zone = injector.get(NgZone)
        this.detector = injector.get(ChangeDetectorRef)
        this.platform = injector.get(PlatformService)
        this.app = injector.get(AppService)
        this.notifications = injector.get(NotificationsService)
        const registry=injector.get(WorkspaceRegistry,null) as WorkspaceRegistry|null
        this.registry=registry?.aiSessions?registry:undefined
        this.sessionSubscription=this.registry?.aiSessions.changed.subscribe(()=>{
            if(this.reviewTarget&&!this.reviewSessions.some(item=>String(item.id)===this.reviewTarget))this.reviewTarget=''
            this.render()
        })
    }
    get reviewSessions():AiSession[] {
        return this.registry?.aiSessions.list.filter(item=>['idle','done'].includes(item.state))??[]
    }
    private reviewTaskText():string|undefined {
        if(!this.workspace||this.diffPatch===undefined)return
        return buildReviewTask({workspace:this.workspace,filePath:this.filePath,patch:this.diffPatch,
            label:this.diffLabel,staged:this.diffStaged,snapshot:this.diffSnapshot,description:this.diffDescription,note:this.reviewNote})
    }
    copyReviewTask():void {
        const task=this.reviewTaskText()
        if(!task)return
        this.platform.setClipboard({text:task})
        this.notifications.info(t('审查任务已复制'))
    }
    pasteReviewTask():void {
        const task=this.reviewTaskText(),id=Number(this.reviewTarget)
        if(!task||!Number.isInteger(id)||id<=0)return
        const sessions=this.registry?.aiSessions
        const target=sessions?.list.find(item=>item.id===id)
        if(!sessions||!target){this.notifications.error(t('无法粘贴审查任务'),t('目标 AI 会话不存在'));return}
        const result=sessions.sendPrompt(id,task)
        if(!result.ok){this.notifications.error(t('无法粘贴审查任务'),result.error);return}
        focusAiPane(this.app,target.terminal)
        this.notifications.info(t('已粘贴，未提交。请检查已有草稿后按回车发送。'))
    }
    get dirty (): boolean {
        return !this.readonly&&(this.content!==this.original||this.lineEnding!==this.savedLineEnding||this.textEncoding!==this.savedTextEncoding)
    }
    get saveIssue (): {message:string;busy:boolean}|undefined {return this.workspace?.saveIssue?.(this.filePath)}
    get isDiff (): boolean { return this.diffPatch !== undefined }
    get isMarkdown():boolean {return !this.isDiff&&previewKind(this.filePath)==='markdown'}
    get isCsv():boolean {return !this.isDiff&&previewKind(this.filePath)==='csv'}
    get canToggleContentMode():boolean{return !this.isDiff&&!this.readonly&&this.initialContent===undefined}
    get previewActive():boolean{return this.markdownPreview || this.viewOnly}
    async toggleContentMode():Promise<void>{
        if(!this.canToggleContentMode||this.loading||this.saving||this.reconnecting)return
        if(this.previewActive){
            if(this.markdownPreview)this.clearRenderedPreview()
            this.viewOnly=false
            this.focusAfterPreview=true
            return
        }
        if(this.isMarkdown||this.isCsv){
            this.viewOnly=true
            await this.toggleMarkdown()
            return
        }
        this.viewOnly=true
    }
    private clearRenderedPreview():void{
        if(this.isMarkdown||this.isCsv)this.viewOnly=false
        this.markdownPreview=false;this.markdownVersion++;this.markdown='';this.markdownError=''
        this.csv={rows:[],columns:0,truncated:false};this.csvFiltered=[]
    }
    csv:CsvPreview={rows:[],columns:0,truncated:false}
    csvDelimiter='auto'
    csvHeader=true
    csvQuery=''
    csvPage=1
    csvFiltered:Array<{values:string[];index:number}>=[]
    get csvHeaders(){return Array.from({length:this.csv.columns},(_,index)=>this.csvHeader?(this.csv.rows[0]?.[index]||t`列 ${index+1}`):t`列 ${index+1}`)}
    get csvPages(){return Math.max(1,Math.ceil(this.csvFiltered.length/100))}
    get csvPageRows(){return this.csvFiltered.slice((this.csvPage-1)*100,this.csvPage*100)}
    parseTable():void{
        try{
            const delimiter=this.csvDelimiter==='auto'?(this.filePath.toLowerCase().endsWith('.tsv')?'\t':detectDelimiter(this.content)):this.csvDelimiter
            this.csv=parseCsv(this.content,delimiter);this.markdownError='';this.filterTable()
        }catch(error){this.markdownError=String(error)}
    }
    filterTable():void{
        const query=this.csvQuery.toLocaleLowerCase()
        this.csvFiltered=this.csv.rows.flatMap((values,index)=>index===0&&this.csvHeader||
            query&&!values.some(value=>value.toLocaleLowerCase().includes(query))?[]:[{values,index:index+1}])
        this.csvPage=1
    }
    changeCsvPage(delta:number):void{this.csvPage=Math.max(1,Math.min(this.csvPages,this.csvPage+delta))}
    async toggleMarkdown():Promise<void> {
        if((!this.isMarkdown&&!this.isCsv)||this.loading||this.saving)return
        if(this.markdownPreview){this.clearRenderedPreview();return}
        const version=++this.markdownVersion
        this.viewOnly=true;this.markdownPreview=true;this.markdownError=''
        this.search.close()
        if(this.isCsv){this.parseTable();return}
        const content=this.content,path=this.filePath,workspace=this.workspace
        const current=()=>this.markdownPreview&&version===this.markdownVersion&&!this.recoveryController.signal.aborted
        try{
            this.markdown=renderMarkdown(content)
            const assets=new Map<string,string>();let total=0
            for(const href of markdownImages(content)){
                const asset=relativePreviewAsset(path,href,workspace.kind)
                if(!asset||!imageMime(asset)||imageMime(asset)==='image/tiff'||!workspace.readBytes)continue
                try{
                    const bytes=await workspace.readBytes(asset,4*1024*1024,this.recoveryController.signal)
                    if(!current())return
                    total+=bytes.length;if(total>16*1024*1024)break
                    assets.set(href,`data:${imageMime(asset)};base64,${Buffer.from(bytes).toString('base64')}`)
                }catch{if(!current())return}
            }
            if(current())this.markdown=renderMarkdown(content,assets)
        }catch(error){if(current())this.markdownError=String(error)}
    }
    markdownClick(event:MouseEvent):void {
        const anchor=(event.target as Element)?.closest?.('a');if(!anchor)return
        event.preventDefault();const href=anchor.getAttribute('href')??''
        if(/^(?:https?:|mailto:)/i.test(href))void this.platform.openExternal(href)
        else if(href.startsWith('#')){
            let id=href.slice(1);try{id=decodeURIComponent(id)}catch{return}
            for(const heading of Array.from((event.currentTarget as HTMLElement).querySelectorAll('[id]')))
                if(heading.id===id){heading.scrollIntoView();break}
        }
    }
    get waitingForConnection (): boolean { return !this.recoveredEdit && !this.isDiff && this.initialContent===undefined && Boolean(this.workspace?.waitForConnection) }
    get connectionStatus (): string|undefined { return this.workspace?.connectionStatus }
    private retainFileContent=true
    fileContentReleased=false
    private restoreRenderedView=false
    private retentionQueued=false
    private releaseTimer?:ReturnType<typeof setTimeout>
    setFileContentRetained(retained:boolean):void {
        this.retainFileContent=retained
        if(retained&&this.releaseTimer!==undefined){
            clearTimeout(this.releaseTimer)
            this.releaseTimer=undefined
            this.retentionQueued=false
        }
        this.scheduleFileRetention()
    }
    private scheduleFileRetention():void {
        if(this.retentionQueued||this.loading||this.saving||this.reconnecting||this.recoveryController.signal.aborted||
            this.initialContent!==undefined||this.dirty||this.saveIssue||
            this.retainFileContent!==this.fileContentReleased)return
        this.retentionQueued=true
        const reconcile=()=>{
            this.releaseTimer=undefined
            this.retentionQueued=false
            if(this.loading||this.saving||this.reconnecting||this.recoveryController.signal.aborted||
                this.dirty||this.saveIssue||this.retainFileContent!==this.fileContentReleased)return
            if(this.retainFileContent){void this.restoreFileContent();return}
            this.fileContentReleased=true
            this.restoreRenderedView=this.markdownPreview
            this.clearRenderedPreview()
            this.content='';this.original='';this.hash=undefined
            this.editorTextSource=this.editorTextValue=''
            this.lineCountSource=undefined
            this.diff=undefined
            this.search.changed()
        }
        if(this.retainFileContent)queueMicrotask(reconcile)
        else this.releaseTimer=setTimeout(reconcile,filePaneReleaseDelayMs)
    }
    private async restoreFileContent():Promise<void>{
        this.fileContentReleased=false
        this.loading=true;this.error=''
        try{
            if(this.isDiff)this.updateDiff(this.diffPatch!)
            else {
                await this.readFile()
                this.original=this.content
                if(this.search.visible)this.search.changed()
            }
        }catch(error){
            if(this.canReconnect&&isMissingRemotePath(error))return await this.closeMissingFile()
            if(!this.recoveryController.signal.aborted){this.error=String(error);this.readonly=true}
        }finally{this.loading=false;this.render()}
        if(this.restoreRenderedView&&!this.error&&this.retainFileContent)void this.toggleMarkdown()
        this.scheduleFileRetention()
    }
    get visibleHunks (): DiffHunk[] { return this.activeHunk < 0 ? this.diff?.hunks ?? [] : this.diff?.hunks.slice(this.activeHunk,this.activeHunk+1) ?? [] }
    nextHunk (): void { if(this.diff?.hunks.length)this.activeHunk=(this.activeHunk+1)%this.diff.hunks.length }
    previousHunk (): void { if(this.diff?.hunks.length)this.activeHunk=(this.activeHunk<0?this.diff.hunks.length-1:(this.activeHunk-1+this.diff.hunks.length)%this.diff.hunks.length) }
    ngDoCheck (): void {
        this.scheduleFileRetention()
        const title=`${this.dirty||this.saveIssue?'● ':''}${this.isDiff?'Diff':this.readonly?'Read-only':this.waitingForConnection?'Waiting':'Edit'} · ${this.filePath}`
        if(this.title!==title)this.setTitle(title)
    }
    updateDiff(patch:string):void {
        const changed=this.diffPatch!==patch
        this.diffPatch=patch;this.readonly=true;this.error=''
        if(changed)this.activeHunk=-1
        if(this.fileContentReleased)return
        try{this.diff=parseDiff(patch)}
        catch(error){this.diff=undefined;this.error=String(error)}
    }
    async ngOnInit (): Promise<void> {
        this.setTitle(`${this.isDiff?'Diff':this.readonly?'Read-only':'Edit'} · ${this.filePath}`)
        try {
            if (this.isDiff) { this.updateDiff(this.diffPatch!); return }
            this.workspace=await resolveFileWorkspace(this.workspace,this.recoveryController.signal)
            this.watchSshReconnects()
            if(this.recoveredEdit){Object.assign(this,this.recoveredEdit);return}
            else if (this.initialContent !== undefined) { this.content = this.initialContent; this.readonly = true }
            else {
                const readStarted=performance.now()
                logFileRecovery('editor-read-start',{filePath:this.filePath,workspace:fileWorkspaceToken(this.workspace)})
                await this.readFile()
                logFileRecovery('editor-read-ready',{filePath:this.filePath,elapsedMs:Math.round((performance.now()-readStarted)*100)/100,mode:'full'})
            }
            this.original = this.content
        } catch (error) {
            if(error instanceof ReadRestarted){this.original=this.content;return}
            if(this.canReconnect&&isMissingRemotePath(error))return await this.closeMissingFile()
            logFileRecovery('editor-load-error',{filePath:this.filePath,cancelled:this.recoveryController.signal.aborted,error:String(error)})
            this.error = String(error); this.readonly = true
        }
        finally {
            this.loading = false
            if(this.renderOnOpen&&!this.error&&!this.initialFind&&!this.recoveryController.signal.aborted)void this.toggleMarkdown()
            if(this.initialFind)this.search.restore(this.initialFind)
            if(!this.recoveryController.signal.aborted&&!this.isDiff&&this.initialContent===undefined&&!this.waitingForConnection)this.trackOpenFile()
            this.render()
        }
    }
    private trackOpenFile():void {
        const workspace=this.workspace
        let closed=false
        const session=workspace.kind==='remote'?remoteWorkspaceSession(workspace):undefined
        const subscription=session?.willDestroy$?.subscribe(()=>{
            closed=true
            if(this.workspace===workspace)this.sshReadVersion++
        })
        const unregister=registerOpenedWorkspaceFile({workspace,filePath:this.filePath,text:()=>this.editorText,refresh:async()=>{
            if(!closed&&this.workspace===workspace)await this.reloadOpenFile()
        }})
        this.unregisterFile=()=>{subscription?.unsubscribe();unregister()}
    }
    async reloadOpenFile (): Promise<void> {
        if(!this.retainFileContent||this.fileContentReleased||this.loading||this.saving||(this.readonly&&!this.error)||this.dirty||this.saveIssue)return
        if(this.reconnecting||this.sshReconnectTimers.size)return
        const original=this.original,workspace=this.workspace,version=this.sshReadVersion
        const current=()=>workspace===this.workspace&&version===this.sshReadVersion&&!this.recoveryController.signal.aborted
        try {
            const file=await workspace.read(this.filePath)
            if(!current()||this.loading||this.saving||(this.readonly&&!this.error)||this.dirty||this.saveIssue||this.original!==original)return
            this.content=file.content;this.original=file.content;this.hash=file.hash
            this.error='';this.readonly=false
            if(this.markdownPreview){this.clearRenderedPreview();await this.toggleMarkdown()}
        } catch(error) {
            if(current()&&workspace.kind==='remote')await new Promise(resolve=>setTimeout(resolve,150))
            if(current()&&workspace.kind==='remote'&&!this.dirty&&!this.saving&&isMissingRemotePath(error))return await this.closeMissingFile()
            if(current())this.error=String(error)
        }finally{this.render()}
    }
    private async closeMissingFile():Promise<void> {
        if(this.recoveryController.signal.aborted)return
        this.notifications.info(t('远端文件路径不存在'),this.filePath)
        if(this.app.tabs.includes(this))await this.app.closeTab(this,false)
        else this.destroy()
    }
    async reconnectFile():Promise<void> {
        if(!this.canReconnect||this.reconnecting||this.loading||this.saving)return
        const token=fileWorkspaceToken(this.workspace)
        if(!token)return
        this.reconnecting=true
        const version=++this.sshReadVersion
        const preserve=this.dirty||!!this.saveIssue
        try{
            this.reconnectPool??=new FileSessionPool(this.app,this.injector)
            const session=await this.reconnectPool.get(token,true)
            if(this.recoveryController.signal.aborted)return
            if(!session)throw new Error(t('请先重新连接原 SSH 终端，再重试打开文件'))
            const replacement=remoteWorkspace(session,token.root)
            const target=posix.resolve(token.root,this.filePath)
            try{
                const sftp=await optionalSftp(session)
                if(sftp)await sftp.stat(target)
                else {
                    const result=await replacement.run(`LC_ALL=C stat -- ${shellQuote(target)}`,this.recoveryController.signal)
                    if(result.exitCode!==0)throw new Error(result.stderr||t('无法读取远端文件的修改时间或大小'))
                }
            }catch(error){
                if(!isMissingRemotePath(error))throw error
                await this.closeMissingFile()
                return
            }
            if(this.recoveryController.signal.aborted)return
            this.workspace=replacement
            if(!preserve&&!this.fileContentReleased){
                await this.readFile()
                this.original=this.content
                this.readonly=this.largeTextReadOnly
                this.clearRenderedPreview()
            }
            this.unregisterFile?.()
            this.trackOpenFile()
            this.error=''
        }catch(error){
            if(version===this.sshReadVersion&&!this.recoveryController.signal.aborted){
                if(isMissingRemotePath(error))return await this.closeMissingFile()
                await new Promise(resolve=>setTimeout(resolve,150))
                if(version===this.sshReadVersion&&!this.recoveryController.signal.aborted)this.error=String(error)
            }
        }finally{this.reconnecting=false;this.scheduleFileRetention();this.render()}
    }
    private watchSshReconnects():void{
        if(this.workspace?.kind!=='remote')return
        const token=fileWorkspaceToken(this.workspace)
        if(!token)return
        for(const top of this.app.tabs??[]){
            const tabs='getAllTabs' in top?(top as any).getAllTabs():[top]
            for(const tab of tabs){
                if(!isSshTab(tab)||!tab.sessionChanged$)continue
                const profile=tab.sshSession?.profile??tab.profile
                if(!profile||profile.options.host!==token.host||(profile.options.port??22)!==(token.port??22)||
                    (token.profileId&&profile.id!==token.profileId)||
                    (tab.sshSession?.authUsername??profile.options.user)!==token.user)continue
                this.sshReconnectSubscriptions.push(tab.sessionChanged$.subscribe(shell=>{
                    // A refresh on the previous shell can settle after the next shell opens.
                    this.sshReadVersion++
                    const key=tab as object,old=this.sshReconnectTimers.get(key)
                    if(old)clearTimeout(old)
                    // A disconnected Tabby shell can leave its SSH wrapper marked open.
                    if(shell===null){this.sshReconnectTimers.delete(key);return}
                    const timer=setTimeout(()=>{
                        this.sshReconnectTimers.delete(key)
                        const session=tab.sshSession
                        if(tab.session===null||!session?.open)return
                        void queueReconnect(session,async()=>{
                            if(tab.session!==null&&tab.sshSession===session&&session.open&&!this.recoveryController.signal.aborted)await this.reconnectFile()
                        })
                    },300)
                    this.sshReconnectTimers.set(key,timer)
                }))
            }
        }
    }
    async getRecoveryToken(options?:GetRecoveryTokenOptions):Promise<RecoveryToken|null> {
        const workspace=this.workspace&&fileWorkspaceToken(this.workspace)
        if(!workspace)return null
        const state:Record<string,unknown>={arwPaneLayout:this.arwPaneLayout,readonly:this.readonly,initialContent:this.initialContent,diffPatch:this.diffPatch,
            diffLabel:this.diffLabel,diffSnapshot:this.diffSnapshot,diffDescription:this.diffDescription,diffStaged:this.diffStaged,diffMode:this.diffMode,
            viewOnly:this.viewOnly,renderOnOpen:this.markdownPreview,softWrap:this.softWrap,lineEnding:this.lineEnding,
            textEncoding:this.textEncoding,savedLineEnding:this.savedLineEnding,savedTextEncoding:this.savedTextEncoding}
        if(options?.includeState!==false&&this.dirty)state.recoveredEdit={content:this.content,original:this.original,hash:this.hash}
        if(this.saveIssue){state.initialContent=this.content;delete state.recoveredEdit}
        return {type:'arw-editor',workspace,filePath:this.filePath,state}
    }
    ngAfterViewInit (): void { this.viewReady=true;this.removePaneHeader=addFileCloseButton(this,this.app,error=>this.notifications.error(t('关闭文件失败'),String(error))) }
    ngOnDestroy (): void { this.code?.destroy();this.code=undefined;clearTimeout(this.releaseTimer);for(const timer of this.sshReconnectTimers.values())clearTimeout(timer);this.sshReconnectTimers.clear();this.sshReconnectSubscriptions.forEach(subscription=>subscription.unsubscribe());this.sshReconnectSubscriptions=[];this.sessionSubscription?.unsubscribe();this.removePaneHeader?.();this.search.destroy();this.recoveryController.abort();this.reconnectPool?.dispose();this.unregisterFile?.(); super.ngOnDestroy() }
    private async checkWriteLimit(content?:string):Promise<void>{
        if(content!==undefined)checkFileWriteSize(this.workspace.kind,Buffer.byteLength(content))
        const size=await this.workspace.fileSize?.(this.filePath,this.recoveryController.signal)
        if(size!==undefined)checkFileWriteSize(this.workspace.kind,size)
    }
    async save (): Promise<void> {
        if (this.readonly || this.reconnecting || this.saving || this.loading || !this.dirty || this.saveIssue) return
        this.saving = true; this.error = ''
        try {
            await this.checkWriteLimit()
            const content = this.formattedText(this.content)
            checkFileWriteSize(this.workspace.kind,Buffer.byteLength(content))
            let file
            try { file=await this.workspace.write(this.filePath,content,this.hash) }
            catch(error){
                if(this.workspace.kind==='remote'&&isFileMissing(error)){await this.closeMissingFile();return}
                if(!isFileConflict(error)||this.saveIssue)throw error
                if(this.recoveryController.signal.aborted)return
                const choice=await this.platform.showMessageBox({type:'warning',
                    message:t('文件已被修改，是否覆盖？'),detail:this.filePath,
                    buttons:[t('否，刷新内容'),t('是，覆盖')],defaultId:0,cancelId:0})
                if(this.recoveryController.signal.aborted)return
                if(choice.response!==1){
                    file=await this.workspace.read(this.filePath)
                    this.content=file.content;this.original=file.content;this.hash=file.hash
                    this.clearRenderedPreview()
                    if(this.search.visible)this.search.changed()
                    return
                }
                file=await this.workspace.write(this.filePath,content)
            }
            this.hash=file.hash;this.content=this.displayText(content).replace(/\r\n?/g,'\n');this.original=this.content
            this.savedLineEnding=this.lineEnding;this.savedTextEncoding=this.textEncoding
        }
        catch (error) {
            if(this.workspace.kind==='remote'&&isFileMissing(error)){await this.closeMissingFile();return}
            this.error=String(error)
        }
        finally { this.saving = false; this.render() }
    }
    async verifySave (): Promise<void> {
        if(this.saving||this.loading||!this.saveIssue||this.saveIssue.busy||!this.workspace.verifySave)return
        this.saving=true;this.error=''
        try {
            const file=await this.workspace.verifySave(this.filePath)
            this.hash=file.hash;this.original=file.content
        }catch(error){this.error=String(error)}
        finally{this.saving=false;this.render()}
    }
    async reloadSave (): Promise<void> {
        if(this.saving||this.loading||this.saveIssue?.busy||!this.workspace.reloadSave)return
        const confirmation=await this.platform.showMessageBox({type:'warning',message:t('重新加载会放弃本地修改，是否继续？'),buttons:[t('取消'),t('重新加载')],defaultId:0,cancelId:0})
        if(confirmation.response!==1)return
        this.saving=true;this.error=''
        try {
            const file=await this.workspace.reloadSave(this.filePath)
            this.content=file.content;this.original=file.content;this.hash=file.hash
            this.clearRenderedPreview()
        }catch(error){this.error=String(error)}
        finally{this.saving=false;this.render()}
    }
    async retrySave (): Promise<void> {
        if(this.readonly||this.saving||this.loading||!this.saveIssue||this.saveIssue.busy||!this.workspace.retrySave)return
        const confirmation=await this.platform.showMessageBox({type:'warning',message:t('再次保存将用本地内容覆盖远端文件，是否继续？'),buttons:[t('取消'),t('再次保存')],defaultId:0,cancelId:0})
        if(confirmation.response!==1)return
        this.saving=true;this.error=''
        const content=this.formattedText(this.content)
        try {
            await this.checkWriteLimit(content)
            const file=await this.workspace.retrySave(this.filePath,content)
            this.hash=file.hash;this.content=this.displayText(content).replace(/\r\n?/g,'\n');this.original=this.content
            this.savedLineEnding=this.lineEnding;this.savedTextEncoding=this.textEncoding
        }catch(error){this.error=String(error)}
        finally{this.saving=false;this.render()}
    }
    async canClose (): Promise<boolean> {
        if (this.saving) return false
        if (!this.dirty && !this.saveIssue) return true
        return (await this.platform.showMessageBox({ type: 'warning', message: t('文件尚未保存，放弃修改并关闭？'), buttons: [t('取消'), t('放弃修改')], defaultId: 0, cancelId: 0 })).response === 1
    }
}

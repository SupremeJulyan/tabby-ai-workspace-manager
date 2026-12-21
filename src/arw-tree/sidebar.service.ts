import { WORKSPACE_SURFACES } from '../shared/workspace-surfaces'
import { visibleInLayer } from '../shared/small-screen'
import { SmallScreenController, SMALL_SCREEN_STYLES } from './small-screen'
import { SCROLLBAR_STYLES } from '../shared/scrollbar-styles'
import { SPLIT_DIVIDER_STYLES } from '../shared/split-divider-styles'
import { t } from '../shared/i18n'
import { ApplicationRef, ComponentFactoryResolver, ComponentRef, Injectable, Injector, NgZone } from '@angular/core'
import { AppService, ConfigService, NotificationsService, ThemesService } from 'tabby-core'
import { ArwTreeComponent } from './tree.component'
import { applyArwFont } from './fonts'
import { ArwEditorComponent } from './editor.component'
import { ArwPreviewComponent } from './preview.component'

/** Owns the single host DOM insertion point; feature components use Angular. */
@Injectable()
export class SidebarService {
    private smallScreen?:SmallScreenController
    private component?: ComponentRef<ArwTreeComponent>
    private host?: HTMLElement
    private container?: HTMLElement
    private visible = true
    private tabVisibility = new WeakMap<object, boolean>()
    private installed = false
    private focusSubscription?:{unsubscribe():void}
    private subscriptions:Array<{unsubscribe():void}>=[]
    constructor (private app: AppService, private application: ApplicationRef, private resolver: ComponentFactoryResolver,
        private injector: Injector, private zone: NgZone, private notifications: NotificationsService,
        private config?: ConfigService) { }
    install (): void {
        if(this.installed)return
        this.installed=true
        this.subscriptions.push(this.app.activeTabChange$.subscribe(()=>this.watchActiveTab()))
        this.watchActiveTab()
        this.app.ready$.subscribe(()=>this.mount())
    }
    private mount (attempt=0):void {
        if(this.component)return
        const content=document.querySelector<HTMLElement>('app-root tab-body')?.parentElement
            ?? document.querySelector<HTMLElement>('app-root start-page')?.parentElement
            ?? document.querySelector<HTMLElement>('app-root .content.main > .content')
        if(!content){
            if(attempt<20)setTimeout(()=>this.mount(attempt+1),100)
            else this.notifications.error(t('ARW：未找到兼容的工作区侧栏挂载位置'))
            return
        }
        this.zone.run(()=>{
            this.component=this.resolver.resolveComponentFactory(ArwTreeComponent).create(this.injector)
            this.application.attachView(this.component.hostView)
            const host=this.component.location.nativeElement as HTMLElement
            this.host=host
            host.classList.add('arw-tree-host')
            this.applyFont()
            const apply=()=>this.applyFont()
            if(this.config) {
                this.subscriptions.push(this.config.changed$.subscribe(apply))
                this.subscriptions.push(this.config.ready$.subscribe(apply))
            }
            Object.assign(host.style,{position:'absolute',left:'0',top:'0',bottom:'0',width:'var(--arw-sidebar-width,300px)',zIndex:'20'})
            const style=document.createElement('style')
            style.textContent='.arw-tree-layout > .content-tab-active{margin-left:var(--arw-sidebar-width,300px)!important;width:calc(100% - var(--arw-sidebar-width,300px))!important}.arw-tree-resizer:hover,.arw-tree-resizer:focus{background:#73a9ed55!important}'+SPLIT_DIVIDER_STYLES+SCROLLBAR_STYLES+SMALL_SCREEN_STYLES+WORKSPACE_SURFACES
            host.append(style)
            content.classList.add('arw-tree-layout');content.prepend(host)
            this.container=content
            const themes=this.injector.get(ThemesService,null)
            const syncSelection=()=>{
                const scheme=themes?._getActiveColorScheme?.() ?? this.config?.store?.terminal?.colorScheme
                content.style.setProperty('--arw-selection',scheme?.selection ?? '#88888888')
            }
            syncSelection()
            if(themes?.themeChanged$)this.subscriptions.push(themes.themeChanged$.subscribe(syncSelection))
            if(this.config)this.subscriptions.push(this.config.changed$.subscribe(syncSelection))
            this.component.changeDetectorRef.detectChanges()
            const resize=document.createElement('div')
            resize.className='arw-tree-resizer'
            resize.tabIndex=0
            resize.setAttribute('role','separator')
            resize.setAttribute('aria-label',t('调整 ARW 侧栏宽度'))
            resize.setAttribute('aria-orientation','vertical')
            Object.assign(resize.style,{position:'absolute',right:'0',top:'0',bottom:'0',width:'5px',cursor:'col-resize',touchAction:'none',zIndex:'2'})
            let width=300
            const update=(value:number)=>{
                width=Math.max(240,Math.min(Math.max(240,Math.min(520,window.innerWidth-200)),value))
                content.style.setProperty('--arw-sidebar-width',`${width}px`)
                resize.setAttribute('aria-valuenow',String(width))
            }
            try{const saved=Number(localStorage.getItem('arw.sidebar.width'));if(Number.isFinite(saved)&&saved>=240)width=saved}catch{}
            update(width)
            const save=()=>{try{localStorage.setItem('arw.sidebar.width',String(width))}catch{}}
            resize.onpointerdown=event=>{
                if(event.button!==0)return
                event.preventDefault()
                const initial=width,start=event.clientX
                const move=(next:PointerEvent)=>update(initial+next.clientX-start)
                const end=()=>{window.removeEventListener('pointermove',move);window.removeEventListener('pointerup',end);window.removeEventListener('pointercancel',end);save()}
                window.addEventListener('pointermove',move)
                window.addEventListener('pointerup',end,{once:true})
                window.addEventListener('pointercancel',end,{once:true})
            }
            resize.onkeydown=event=>{
                if(!['ArrowLeft','ArrowRight'].includes(event.key))return
                event.preventDefault();update(width+(event.key==='ArrowRight'?10:-10));save()
            }
            host.append(resize)
            this.smallScreen=new SmallScreenController(this.app,this.config,content,()=>this.updateVisibility())
            this.updateVisibility()
        })
    }
    private applyFont():void {
        const terminal=this.config?.store?.terminal
        applyArwFont(this.host,terminal)
        applyArwFont(document.documentElement,terminal)
    }
    ngOnDestroy():void {
        this.container?.style.removeProperty('--arw-selection')
        this.smallScreen?.dispose()
        this.focusSubscription?.unsubscribe()
        this.subscriptions.forEach(subscription=>subscription.unsubscribe())
    }
    toggle ():void {
        this.visible=!this.visible
        if(this.app.activeTab)this.tabVisibility.set(this.app.activeTab,this.visible)
        if(!this.component)this.mount()
        this.updateVisibility()
    }
    private updateVisibility():void {
        const tab=this.app.activeTab
        const panes=tab&&'getAllTabs' in tab?(tab as any).getAllTabs():[tab]
        const hasSource=panes.some((pane:any)=>pane?.profile && !pane.profile.options?.env?.ARW_WORKSPACE_ROOT)
        const fileOnly=panes.every((pane:any)=>pane instanceof ArwEditorComponent||pane instanceof ArwPreviewComponent)
        const aiOnly=panes.every((pane:any)=>Boolean(pane?.profile?.options?.env?.ARW_WORKSPACE_ROOT))
        const visible=this.smallScreen?.active?this.smallScreen.layer==='files':this.visible&&(hasSource||(!fileOnly&&!aiOnly))
        if(this.host){
            this.host.style.display=visible?'':'none'
            this.host.style.width=this.smallScreen?.active&&!panes.some((pane:any)=>pane&&visibleInLayer(pane,'files'))?'100%':'var(--arw-sidebar-width,300px)'
        }
        this.container?.classList.toggle('arw-tree-layout',visible)
    }
    private watchActiveTab():void {
        this.focusSubscription?.unsubscribe()
        const tab=this.app.activeTab
        this.visible=tab?(this.tabVisibility.get(tab)??true):true
        this.focusSubscription=tab&&'focusChanged$' in tab?(tab as any).focusChanged$.subscribe(()=>this.updateVisibility()):undefined
        this.updateVisibility()
    }
}

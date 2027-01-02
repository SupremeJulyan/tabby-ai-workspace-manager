import type { BaseTabComponent } from 'tabby-core'

const highlights = new WeakMap<object, () => void>()

export function highlightPane(tab:BaseTabComponent,group?:object):void {
    const view=tab.viewContainerEmbeddedRef??tab.hostView as {rootNodes?:HTMLElement[]}
    const host:HTMLElement|undefined=view?.rootNodes?.find((node:HTMLElement)=>node.nodeType===1) ?? (tab as any).element?.nativeElement
    const key=group??host
    if(!key)return
    highlights.get(key)?.()
    if(!host?.style)return
    const {style}=host
    const saved=['outline','outline-offset'].map(key=>({key,value:style.getPropertyValue(key),priority:style.getPropertyPriority(key)}))
    style.setProperty('outline','3px solid #ef4444','important')
    style.setProperty('outline-offset','-3px','important')
    const clear=()=>{
        clearTimeout(timer)
        for(const {key,value,priority} of saved){
            if(value)style.setProperty(key,value,priority)
            else style.removeProperty(key)
        }
        highlights.delete(key)
    }
    const timer=setTimeout(clear,1500)
    highlights.set(key,clear)
}

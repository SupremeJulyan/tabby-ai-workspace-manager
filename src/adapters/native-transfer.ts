import { FileDownload, FileUpload, type FileTransfer, type PlatformService } from 'tabby-core'
import type { StartTransfer } from './sftp-copy'

// Tabby determines the direction with instanceof. ARW owns the actual file
// handles, so the panel only needs the native counters and cancellation flag.
function progressType(Base:typeof FileTransfer) {
    return class extends Base {
        private finished=false
        constructor(private name:string,private size?:number){super()}
        getName(){return this.name}
        getMode(){return 0o600}
        getSize(){return this.size??this.getCompletedBytes()}
        isComplete(){return this.finished&&!this.isCancelled()}
        close(){}
        advance(bytes:number){this.increaseProgress(bytes)}
        finish(success:boolean){
            if(success)this.finished=true
            else if(!this.isCancelled())this.cancel()
        }
    }
}

// The picker methods publish on this subject after choosing a path. CLI
// callers already supplied the paths, so never open a second native picker.
export function nativeTransfers(platform?:PlatformService):StartTransfer|undefined {
    const host=platform as unknown as {
        fileTransferStarted?:{next(transfer:FileTransfer):void}
        zone?:{run(action:()=>void):void}
    }
    const events=host?.fileTransferStarted
    if(!events?.next||!FileDownload||!FileUpload)return
    const Download=progressType(FileDownload),Upload=progressType(FileUpload)
    return (direction,name,size)=>{
        const Progress=direction==='read'?Download:Upload
        const progress=new Progress(name,size)
        const publish=()=>events.next(progress)
        if(host.zone)host.zone.run(publish)
        else publish()
        return progress
    }
}

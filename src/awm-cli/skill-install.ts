import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const digest=(content:string)=>createHash('sha256').update(content).digest('hex')
async function inspect(path:string){
    return lstat(path).catch(error=>{if(error.code!=='ENOENT')throw error;return undefined})
}

/** Publish only our own skill. Never replace a user skill, follow linked directories or edit CLI settings. */
export async function manageAwmSkill(source:string,home:string,remove=false):Promise<void>{
    const bundled=join(dirname(source),'skills','awm-cli','SKILL.md')
    if(!remove&&!(await inspect(bundled))?.isFile())return
    let root=home
    for(const segment of ['.agents','skills']){
        root=join(root,segment)
        if(!remove)await mkdir(root,{mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error})
        if(!(await inspect(root))?.isDirectory())return
    }
    const dir=join(root,'awm-cli'),file=join(dir,'SKILL.md'),marker=join(dir,'.tabby-awm-owner')
    const previous=await inspect(dir)
    if(previous){
        if(!previous.isDirectory()||!(await inspect(marker))?.isFile()||!(await inspect(file))?.isFile())return
        const content=await readFile(file,'utf8')
        if(await readFile(marker,'utf8')!==JSON.stringify([source,digest(content)]))return
        if(remove){
            await rm(file);await rm(marker)
            await rmdir(dir).catch(error=>{if(error.code!=='ENOTEMPTY')throw error})
            return
        }
        if(content===await readFile(bundled,'utf8'))return
        await rm(file);await rm(marker)
    }else{
        if(remove)return
        await mkdir(dir,{mode:0o700})
    }
    const skill=await readFile(bundled,'utf8')
    await writeFile(file,skill,{flag:'wx',mode:0o600})
    await writeFile(marker,JSON.stringify([source,digest(skill)]),{flag:'wx',mode:0o600})
}

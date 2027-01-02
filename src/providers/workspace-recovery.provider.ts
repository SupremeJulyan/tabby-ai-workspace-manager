import { ProfilesService, TabRecoveryProvider, type BaseTabComponent, type RecoveryToken } from 'tabby-core'
import { Injectable, Injector } from '@angular/core'
import { WorkspaceRegistry } from '../services/workspace-registry.service'
import { restoredWorkspaceProfile } from '../shared/workspace-recovery'

@Injectable()
export class WorkspaceRecoveryProvider extends TabRecoveryProvider<BaseTabComponent> {
    constructor(private injector:Injector){super()}
    async applicableTo(token:RecoveryToken):Promise<boolean>{
        return token.type==='arw-ai:local'||token.type==='arw-workspace:ssh'||token.type==='arw-workspace:local'
    }
    async recover(token:RecoveryToken){
        const profile=token.profile
        // Tabby may snapshot the PTY environment before decorators run. Mint credentials
        // during recovery, never in the serialized profile.
        if(token.type==='arw-ai:local'){
            if(profile?.type!=='local'||!profile.options?.env?.ARW_WORKSPACE_ROOT)throw Error('Invalid AI recovery token')
            const env={...profile.options.env}
            for(const key of Object.keys(env))if(/^AWM_/i.test(key))delete env[key]
            Object.assign(env,this.injector.get(WorkspaceRegistry).collaboration?.environment())
            const prepared={...profile,options:{...profile.options,env}}
            const parameters=await this.injector.get(ProfilesService).newTabParametersForProfile(prepared)
            if(!parameters)throw Error('AI profile provider is unavailable')
            return {...parameters,inputs:{...parameters.inputs,savedState:token.savedState}}
        }
        if(!profile||token.type!==`arw-workspace:${profile.type}`||typeof profile.options?.arwWorkspace?.root!=='string')
            throw new Error('Invalid workspace recovery token')
        // Supply cwd/login scripts before the host creates and starts the session.
        const prepared=restoredWorkspaceProfile(profile)
        const parameters=await this.injector.get(ProfilesService).newTabParametersForProfile(prepared)
        if(!parameters)throw new Error('Workspace profile provider is unavailable')
        const resolved=parameters.inputs?.profile??prepared
        return {...parameters,inputs:{...parameters.inputs,profile:{...resolved,options:{...resolved.options,
            arwWorkspace:prepared.options.arwWorkspace,arwProjectWorkspaceId:prepared.options.arwProjectWorkspaceId}},savedState:token.savedState}}
    }
}

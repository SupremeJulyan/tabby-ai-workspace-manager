import { scaleTypography } from './fonts'

export const REMOTE_HOSTS_TEMPLATE = `
<header (contextmenu)="menu($event)">
  <button class="panel-toggle" (click)="togglePanel()" [title]="'远程主机配置' | arwTranslate" [attr.aria-expanded]="expanded" aria-controls="arw-host-list">
    <i class="chevron fas" [class.fa-chevron-down]="expanded" [class.fa-chevron-right]="!expanded"></i>
    <i class="fas fa-server"></i><strong>{{ '远程主机配置' | arwTranslate }}</strong>
  </button>
  <button class="tool" (click)="add()" [disabled]="busy" [title]="'新增主机配置' | arwTranslate" [attr.aria-label]="'新增主机配置' | arwTranslate"><i class="fas fa-plus"></i></button>
  <button class="tool" (click)="refresh()" [disabled]="loading" [title]="'刷新' | arwTranslate" [attr.aria-label]="'刷新' | arwTranslate"><i class="fas fa-sync-alt" [class.spin]="loading"></i></button>
  <button class="tool" (click)="menu($event)" aria-haspopup="menu" [title]="'更多操作' | arwTranslate" [attr.aria-label]="'更多操作' | arwTranslate"><i class="fas fa-ellipsis-h"></i></button>
</header>
<div *ngIf="expanded" id="arw-host-list" [attr.aria-busy]="loading" [attr.aria-label]="'远程主机配置' | arwTranslate" role="region">
  <div *ngIf="error" class="host-error" role="alert">{{error}}</div>
  <div *ngIf="!hosts.length && !loading" class="empty">
    <div *ngIf="!error">{{ '尚未配置远程主机。' | arwTranslate }}</div>
    <button (click)="add()" [disabled]="busy">{{ '新增主机配置' | arwTranslate }}</button>
    <button (click)="openSettings()">{{ '打开配置' | arwTranslate }}</button>
  </div>
  <div *ngFor="let host of hosts; trackBy: trackHost">
    <div class="host-row" [class.active]="active(host) && !expandedHosts.has(host.host)">
      <button class="entry" (click)="toggle(expandedHosts, host.host)" [attr.aria-expanded]="expandedHosts.has(host.host)" [title]="host.host">
        <i class="chevron fas" [class.fa-chevron-down]="expandedHosts.has(host.host)" [class.fa-chevron-right]="!expandedHosts.has(host.host)"></i>
        <i class="fas fa-server" [class.online]="showStatus && connected(host)"></i>
        <span class="label">{{host.logins.length === 1 ? host.logins[0].name || host.host : host.host}}</span>
        <small *ngIf="host.logins.length === 1 && host.logins[0].name && !host.logins[0].name.includes(host.host)">{{host.host}}</small>
        <small *ngIf="host.logins.length > 1">{{host.logins.length}}</small>
      </button>
      <div class="actions">
        <button class="tool" [disabled]="busy" (click)="add(host)" [title]="'添加主机登录配置' | arwTranslate" [attr.aria-label]="'添加主机登录配置' | arwTranslate"><i class="fas fa-plus"></i></button>
        <ng-container *ngIf="editable(host)">
          <button class="tool" [disabled]="busy" (click)="editHost(host)" [title]="'打开主机配置' | arwTranslate" [attr.aria-label]="'打开主机配置' | arwTranslate"><i class="fas fa-cog"></i></button>
          <button class="tool remove" [disabled]="busy" (click)="removeHost(host)" [title]="'删除此主机的自建配置' | arwTranslate" [attr.aria-label]="'删除此主机的自建配置' | arwTranslate"><i class="far fa-trash-alt"></i></button>
        </ng-container>
      </div>
    </div>
    <div class="children" *ngIf="expandedHosts.has(host.host)">
      <div *ngFor="let login of host.logins; trackBy: trackLogin">
        <div class="host-row" [class.active]="activeKey === login.key">
          <button class="entry" (click)="recent(login.key).length ? toggle(expandedLogins, login.key) : connect(login)"
            [attr.aria-expanded]="recent(login.key).length ? expandedLogins.has(login.key) : null" [title]="description(login)">
            <i class="chevron fas" [class.fa-chevron-down]="recent(login.key).length && expandedLogins.has(login.key)" [class.fa-chevron-right]="recent(login.key).length && !expandedLogins.has(login.key)"></i>
            <i class="far fa-user" [class.online]="showStatus && status.has(login.key)"></i>
            <span class="label">{{login.user || ('登录时询问' | arwTranslate)}}{{login.port === 22 ? '' : ':' + login.port}}</span>
            <small *ngIf="host.logins.length > 1" class="profile-name">{{login.name}}</small>
            <small *ngIf="showStatus" class="state" [class.online]="status.has(login.key)" [class.failed]="status.get(login.key) === '转发错误'">{{ (status.get(login.key) || '未连接') | arwTranslate }}</small>
          </button>
          <div class="actions">
            <button class="tool" [disabled]="busy" (click)="openDirectory(login)" [title]="'打开远程目录' | arwTranslate" [attr.aria-label]="'打开远程目录' | arwTranslate"><i class="far fa-folder-open"></i></button>
            <button class="tool" [disabled]="busy" (click)="connect(login)" [title]="'打开远程终端' | arwTranslate" [attr.aria-label]="'打开远程终端' | arwTranslate"><i class="fas fa-terminal"></i></button>
            <ng-container *ngIf="!login.readOnly">
              <button class="tool" [disabled]="busy" (click)="manage(login,'editProfile')" [title]="'编辑登录配置' | arwTranslate" [attr.aria-label]="'编辑登录配置' | arwTranslate"><i class="fas fa-cog"></i></button>
              <button class="tool remove" [disabled]="busy" (click)="manage(login,'deleteProfile')" [title]="'删除配置' | arwTranslate" [attr.aria-label]="'删除配置' | arwTranslate"><i class="far fa-trash-alt"></i></button>
            </ng-container>
          </div>
        </div>
        <div class="children" *ngIf="expandedLogins.has(login.key)">
          <div class="host-row" *ngFor="let path of recent(login.key)">
            <button class="entry directory" [disabled]="busy" (click)="connect(login,path)" [title]="path"><i class="far fa-folder"></i><span class="label">{{path}}</span></button>
            <div class="actions">
              <button class="tool" [disabled]="busy" (click)="connect(login,path)" [title]="'打开远程终端' | arwTranslate" [attr.aria-label]="'打开远程终端' | arwTranslate"><i class="fas fa-terminal"></i></button>
              <button class="tool remove" (click)="forget(login,path)" [title]="'移除历史记录' | arwTranslate" [attr.aria-label]="'移除历史记录' | arwTranslate"><i class="fas fa-times"></i></button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</div>
`

export const REMOTE_HOSTS_STYLES = scaleTypography(`
:host{display:flex;flex-direction:column;flex:0 1 auto;min-height:39px;max-height:28%;border-bottom:1px solid var(--arw-border);font:inherit;container-type:inline-size}
*{box-sizing:border-box}
header,.host-row,.actions,button{display:flex;align-items:center}
header{flex:none;padding:6px 12px;gap:1px}
button{font:inherit;color:inherit;cursor:pointer;min-width:0;gap:6px;padding:0;border:none;border-radius:4px;background:transparent;text-align:left}
button:focus-visible{outline:1px solid var(--arw-accent);outline-offset:-1px}
button:disabled{cursor:default;opacity:.5}
.panel-toggle,.entry{flex:1;min-height:26px;font-size:11px}
.panel-toggle{gap:8px}
.panel-toggle .fa-server{width:20px;font-size:14px}
i{width:max(14px,1em);flex:none;text-align:center;color:var(--arw-muted)}
.chevron{width:max(8px,.8em);font-size:8px}
strong,.label,small{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
strong{font-weight:600}
.tool{justify-content:center;flex:none;width:24px;height:24px;font-size:12px}
.tool i{width:100%;font-size:min(1em,16px)}
.tool:hover,.tool:focus-visible{background:var(--arw-hover)}
.tool:hover i,.tool:focus-visible i,.panel-toggle:hover i{color:inherit}
.remove:hover i,.failed,.host-error{color:#ec9b8c}
#arw-host-list{overflow:auto;min-height:0;padding:0 10px 6px 12px}
.host-row{min-height:27px;padding:0 2px;border-radius:4px}
.host-row:hover,.host-row:focus-within{background:var(--arw-hover)}
.host-row.active{background:color-mix(in srgb,var(--arw-accent) 14%,transparent)}
.children{margin-left:6px;padding-left:10px;border-left:1px solid var(--arw-border)}
small,.empty{color:var(--arw-muted);font-size:10px}
small{flex:0 2 auto}
.label{flex:0 1 auto;min-width:min(3em,40%)}
.state{margin-left:auto;padding-right:3px}
.online{color:color-mix(in srgb,#48b56a 65%,var(--theme-fg,#d8dde7))}
.state.failed{color:#ec9b8c}
.directory{padding-left:14px}
.directory i{color:#dfbd79}
.actions{flex:none}
.host-row:not(:hover):not(:focus-within) .actions{width:0;opacity:0;overflow:hidden}
.host-row:hover small,.host-row:focus-within small{display:none}
.empty,.host-error{padding:2px 0 6px 18px;line-height:1.6;overflow-wrap:anywhere}
.empty button{display:inline-flex;margin:3px 12px 0 0;color:var(--arw-accent)}
.empty button:hover{text-decoration:underline}
@container (max-width:16em){
  .panel-toggle .fa-server,.profile-name{display:none}
  .entry{gap:4px}
  .entry .state{max-width:45%;font-size:.8em;flex-shrink:0}
  .children{padding-left:6px}
}
@media (hover:none){.host-row:not(:hover):not(:focus-within) .actions{width:auto;opacity:1}.entry small{display:none}}
@media (prefers-reduced-motion:no-preference){.spin{animation:spin 1s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}}
`)

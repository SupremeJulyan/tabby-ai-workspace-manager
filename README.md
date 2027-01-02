# ai-workspace-manager for Tabby

[简体中文](README.md) | [English](README.en.md)

本地、WSL、SSH 工作区都可加入 AI 工作区；启动 AI 终端会自动定位到对应项目，无需手动配置工作区提示词，也无需在远程主机安装 AI CLI。在 Tabby 中管理工作区，并使用文件浏览与编辑、内容预览、文件传输和 Git 操作。

插件：`tabby-ai-workspace-manager` · 版本：`0.4.1` · [更新日志](CHANGELOG.md)

![工作区总览：远程主机、工作区、AI 会话、编辑器、主终端与 AI 终端窗格](docs/images/demo.png)
![Git 变更审查：变更分组、并排差异、审查说明与发送到 AI 会话](docs/images/demo2.png)
![AI CLI 预设：Codex、Claude Code、Pi、Gemini CLI 等预设与自定义配置](docs/images/demo3.png)
![布局与小屏模式：文件/AI 终端布局、打开文件上限与窗格比例](docs/images/demo4.png)

## 安装

验证环境：Tabby 1.0.238、Node.js 22+、npm、Git。AI CLI 需另行安装并登录。

1. 从 [GitHub Releases](https://github.com/SupremeJulyan/tabby-ai-workspace-manager/releases) 下载 `tabby-ai-workspace-manager-0.4.1.tgz`。若尚未发布，可在本版本源码目录运行 `npm ci --ignore-scripts` 和 `npm run pack:plugin`，从 `artifacts/` 获取安装包。
2. 在 Tabby 中打开 **Settings → Plugins → Open Plugins Directory**，进入该目录执行：

   ```sh
   npm install --omit=dev --legacy-peer-deps /absolute/path/to/tabby-ai-workspace-manager-0.4.1.tgz
   ```

3. 完全退出并重新启动 Tabby。

安装后可使用 `arw` 命令。Windows 使用 WSL AI 终端时，Windows Node.js 需在 PATH 中可用。

Windows PowerShell 使用 `arw.cmd`；macOS 和 Linux 使用 `arw`。例如：`arw.cmd list --json '[{"path":"."}]'`。参数以连字符开头时，在 PowerShell 中引用分隔符，例如 `arw.cmd write file.txt '--' '-text'`。
如果位置参数以连字符开头，在 PowerShell 中将分隔符写为 `'--'`，例如 `arw write file.txt '--' '-text'`。

## 快速开始

1. 打开本地、WSL 终端或连接 SSH，侧栏自动显示对应工作区。
2. 浏览到项目目录，点击路径框旁的 **↑** 保存为工作区；本地、WSL 和 SSH 工作区都可加入 AI 工作区。
3. 默认提供 Codex 和 Claude，启动与恢复命令都带对应的最高权限参数；首项为工作区默认 AI。在 **Tabby 设置 → AI Workspace Manager** 可选择所有 AI 共用的启动 Shell、修改或添加 AI；添加时可选择 Codex、Claude Code、Gemini CLI、OpenCode、GitHub Copilot CLI、Pi 预设，或自定义空白配置。预设会填入最高权限参数，保存前可修改。每条 AI 配置包含启动命令、恢复命令和代理；命令可使用 PATH 名称或完整路径及参数。旧版自定义 AI 配置会保留为首项。
4. 选中已保存工作区后，可为其选择 AI；未单独选择时使用首项默认 AI。显式选择会随工作区保存。点击该工作区的 **AI** 按钮启动，AI 终端会自动关联正确的工作区位置。

AI CLI 需要安装并登录在运行它的环境中（本地或所选 Shell/WSL）；SSH 主机无需安装 AI CLI。远程 AI 终端由本机启动，通过 ARW 访问绑定的远程工作区；无需手动编写工作区提示词或配置远程路径。

## 工作区管理

- 在侧栏顶部展开 **远程主机配置**，点击 **+** 打开 Tabby 原生 SSH 配置窗口。同一主机的登录账号按地址归组，点击单账号主机或登录账号切换到对应标签页，没有时新建。点击箭头展开列表，右键点击自建账号可编辑配置。每个登录配置在本机保留最近 10 个目录。
- 在侧栏编辑或删除自建 SSH 配置会同步到 Tabby。导入的配置为只读，仍可连接。
- 管理、保存和切换本地、SSH 与 WSL 工作区。
- 记忆各标签页的浏览目录、展开状态和 Git 视图。
- 支持目录展开、路径补全和定位终端当前目录。首次点击已保存工作区会打开专属终端，再次点击会切回已有会话。
- 同一标签页中，使用同一 SSH 登录配置的工作区共享一条连接。每个工作区都有独立的 shell，打开时自动执行 `cd`。连接中断后，在任一工作区重连即可恢复其他受影响的终端。手动断开的终端保持断开，原 shell 中的进程和临时变量不会恢复。
- WSL 工作区支持 Linux 原生路径，并沿用来源终端的发行版、用户和环境设置。
- 侧栏宽度可调整，字体与颜色跟随 Tabby 设置。

## 文件编辑与预览

- 浏览文件树，自动或手动刷新目录。
- 使用 CodeMirror 6 编辑文本，使用工具栏的 **预览 / 编辑** 按钮切换模式，双击正文选词。支持语法高亮、代码折叠、多光标、自动缩进和正则查找替换。
- 输入时自动提示。方向键选择，**Tab / Enter** 接受，**Esc** 关闭。输入 `log`（JS/TS）或 `main`（Python）可展开代码片段，**Tab** 跳转到下一处占位符。
- 补全来源包括语言关键词、当前文件和同一工作区已打开文件中的单词。在引号内输入 `./` 或 `../` 可补全相对路径。文件达到 1 MiB 时停用语法分析和自动补全。
- **Ctrl+D** 选择下一个相同词，**Alt+Shift+↑/↓** 添加光标，**Ctrl+/** 切换注释，**Ctrl+G** 跳转到行。
- 保存时提示外部修改冲突，保存失败保留本地编辑。
- 本机和 WSL 工作区可右键选择“上传至…”，选择 SSH 主机和账号，输入远端目录（Tab 补全）。也可从系统文件管理器拖入本地文件。SSH 工作区支持拖拽上传和右键“下载至…”，需要 SFTP。
- 本机、WSL 和 SSH 工作区支持跨工作区复制、剪切和粘贴（Ctrl+C、Ctrl+X、Ctrl+V）。在目标目录确认粘贴，取消确认会保留待粘贴项，右键选择“取消粘贴”或按 Esc 清除待粘贴项。跨 SSH 账号传输会经过本机临时目录，跨端剪切需要远端提供 sha256sum，校验失败时保留源文件。
- 配合 Tabby 标签恢复，恢复编辑、预览、差异页面及未保存内容。

| 预览类型 | 功能 |
| --- | --- |
| PNG、JPEG、GIF、WebP、BMP、SVG、ICO、AVIF、TIFF | 缩放、适应窗口、切换同目录图片 |
| PDF | 翻页、跳页、缩放、打开加密文档 |
| Markdown | 源码编辑、实时预览、显示工作区相对路径图片 |
| CSV / TSV | 分隔符选择、表头、筛选、分页、源码查看 |

远程图片和 PDF 预览需要 SFTP。

## 布局与小屏模式

- 文件和 AI 终端分别支持平铺或叠放，可调整窗格比例。
- 叠放布局可切换页面，其他会话保持运行。
- 在 **Tabby 设置 → AI Workspace Manager → 布局** 中开启 **小屏模式**，保存后立即生效。
- 小屏模式将内容分为 **侧栏与文件、主终端、AI 终端** 三层，每层占满内容区，通过顶部三个按钮切换，切换时会话保持运行。

## Git

- 自动发现当前目录及子项目中的仓库，支持本地、SSH 与 WSL 工作区。
- 查看变更及并排或统一差异，暂存、取消暂存、提交和确认还原。
- 查看提交历史、上游同步状态，切换本地分支。
- 初始化仓库、克隆项目、提取、快进拉取和推送。
- “合并冲突”单独列出未解决的文件。点击文件打开编辑器，解决冲突并保存后点击勾号确认暂存。批量操作跳过冲突文件。

## AI 终端

- 支持配置多条 AI 启动命令、恢复命令和 HTTP/HTTPS 代理；添加时可选择主流 Agent CLI 预设，每条配置可自定义显示名称（如“Codex 内网”），留空时使用可执行文件名。工作区按配置 ID 记住所选 AI，改名不影响选择。
- 选择 Codex、Claude Code、Gemini CLI、OpenCode、GitHub Copilot CLI 或 Pi 预设时，插件会先查找现有命令；未找到时仅从六个固定的官方 npm 包安装到插件自己的用户目录，不覆盖已有安装、不执行用户命令、不修改默认 npm 配置，也不自动提权。WSL 环境需在 WSL 内单独安装。
- 最多同时打开 9 个 AI 终端，支持在同一标签页内收起、恢复和关闭。
- 侧栏 **AI 会话** 按工作区列出当前窗口中的 AI 终端，并显示最近一次提交的提示词预览（截断、过滤敏感内容和命令）。点击会话会切换到对应工作区并聚焦已有窗格，包括已收起和叠放的窗格，不会新建终端。列表收起后仍显示待输入数量。
- Pi、Codex、Claude Code 和 Copilot 可通过 OSC 7501 上报状态。本机 OpenCode 通过随包提供的 TUI 插件上报状态；若已有 `OPENCODE_TUI_CONFIG` 或使用 WSL，则不自动加载。极窄的 OpenCode 窗格可横向滚动，避免终端列数过少导致崩溃。插件会回应 AI 窗格的 OSC 7501 支持查询；Pi 还会自动设置 `PI_PROGRAM_STATUS`。Gemini CLI 通过动态窗口标题的状态图标识别。可显示工作中、待输入、空闲、已完成或失败；待输入指工具报告的对话框或登录请求，不分析聊天内容。其他 CLI、未收到上报或关闭上报时显示未知。
- 每个 AI 终端绑定对应工作区，切换侧栏不影响已有会话。
- 本地和 WSL AI 终端自动从所选工作区路径启动；SSH AI 终端在本机运行，并由 ARW 自动绑定和访问所选远程目录。无需额外配置本地工作区提示词，也无需在远程主机安装 AI CLI（AI CLI 仍需安装并登录在启动它的环境中）。
- 配合 Tabby 标签恢复和 AI CLI 恢复参数，继续之前的会话。
- 通过 ARW 浏览与修改工作区文件、搜索内容、执行命令和操作 Git。
- “远程操作”展示 ARW 操作、状态与错误，远程连接失败后支持重试转发。
- 点击“执行中”旁的停止图标可中止该次调用。调用方收到退出码 `130` 和错误码 `ARW_ABORTED`。已完成的更改不会回滚。终端模式会发送 Ctrl+C，SSH 工作区通过 `setsid` 中止命令进程组。远端缺少 `setsid` 或进程已脱离该组时，请核实进程状态。
- 在差异页填写审查说明后，可复制审查任务，或粘贴到空闲或已完成的 AI 会话。任务包含工作区、文件、差异范围和差异正文。粘贴会在目标会话的光标处插入任务并切换到该窗格，不自动提交。请检查已有草稿后按回车发送。
- 在“远程操作”中选择“可查看差异”，比较操作前快照与当前文件。还原 `write` 或 `edit` 前会检查内容是否又被修改，撤销删除前会检查路径是否已被重新使用。快照仅在对应转发有效时可用。
- 本地或 SSH 终端回到命令提示符后，点击工作区标题右侧的终端按钮。工作区列表会隐藏。点击 **AI** 启动助手，在该分屏运行 `arw exec "pwd"` 会直接把命令发送给原终端，沿用其当前目录和 Shell 环境。关闭模式会恢复列表并停用本次终端连接。交互终端无法可靠返回退出码，`completionKnown: false` 时请核对实际结果。

## ARW CLI

在工作区 AI 终端中，可直接使用 `arw` 操作对应项目：

```sh
arw workspaces
arw list src
arw read README.md --head 40
arw find-text TODO src
arw exec "git status --short"
arw upload ./local-file remote-directory
arw download remote-file ./local-directory
```

批量 `list`、`read`、`find-text` 的过滤条件和 `edit` 的替换项可使用 `--json JSON` 或 `--json-file FILE`。`write PATH TEXT` 默认覆盖；用 `--append` 追加。`exec` 默认返回 JSON，`--raw` 输出原始流；跨平台多行命令建议用 UTF-8 脚本文件 `arw exec --file SCRIPT`（脚本建议使用 LF 换行），避免本地 shell 的引号和转义差异。普通终端可用 `--id ID` 指定目标。运行 `arw COMMAND --help` 查看用法。

在 Tabby SSH 工作区中，`arw list '~/project'` 这样的远端文件参数使用远端账号的家目录。给参数加引号，避免本地 Shell 先展开 `~`。`arw exec 'cd ~/project && pwd'` 也支持简单、未加引号的 `~/` 路径；复杂命令请用远端绝对路径。工作区边界和符号链接检查不变。

## AWM CLI

**多 AI 协作默认关闭。** 在 **Tabby 设置 → AI Workspace Manager → AI 协作** 中开启 **启用 AI 协作（AWM）**，然后新开 AI 终端。主会话可以分派任务、安排并行检查或独立复审，并汇总结果。跨工作区协作还需单独授权。

开关自动保存。关闭后立即断开协作，不会中止或回滚已开始的操作。再次开启时请新开 AI 终端。

`awm` 是独立于 `arw` 的 AI 会话协作命令，仅在 Tabby 的 AI 窗格内可用。它通过当前窗口的本地 IPC 和每个会话独立的随机令牌通信，消息只进入内存收件箱，不会写入终端、自动按回车或执行命令。默认只允许同一工作区内的会话互相发送；输出为 JSON。

```sh
awm list
awm status 2
awm send 2 "请检查登录流程"
awm inbox
awm reply 1 "已定位到问题"
awm wait 30
awm focus 2
awm broadcast "请同步检查登录流程"
awm open codex
awm close 2
awm task create --to 2 "检查登录流程"
awm task list
awm task done 1
awm team create core
awm team add core 1 2
awm team list
```

`awm send 2 -` 从标准输入读取 UTF-8 文本。`awm inbox --read` 读取后标记为已读。`awm open` 在发起会话所在工作区打开新的 AI 窗格，`awm close` 只能关闭其他会话。任务和团队状态仅保存在内存中，按工作区隔离。`awm` 与 `arw` 使用不同的命令入口和权限，不能通过 `awm` 读写文件或执行命令。

### 自动协作（主动启用）

在主会话直接说“启动 DeepSeek，委派它独立检查本次改动，再汇总结果”。如果 DeepSeek 是已配置的 Pi，主会话通过 `awm open DeepSeek` 新建窗格时会自动加载工作扩展并绑定发起者。**无需在新窗格输入 `/awm-worker`、会话编号或确认。** 专用本地工作窗格同样支持自动绑定。新工作会话可使用其自身工具、权限和模型额度，请只使用可信配置。此绑定不跨工作区、不随重启恢复，工作会话不能递归派单。Pi 可用 `/awm-worker off` 停止接新任务。普通消息及 `task create` 不会唤醒 Agent。

随 CLI 安装的 `~/.agents/skills/awm-cli/SKILL.md` 提供协作指南，不覆盖已有同名技能或修改项目文件。`awm guide` 可直接查看。`awm agents` 列出配置名；`awm workers` 只列出最近向本会话请求任务的同工作区空闲工作者，区别于 `awm list` 中的普通聊天。原生 Pi、Claude 启动时会附加简短引导（尊重自定义系统提示等设置）。

以下仅适用于**手动接入已有 Pi 会话**，不是 `awm open` 的前置步骤。运行 `awm worker-path`，将输出路径填入启动命令，例如 `pi -e "扩展绝对路径"`。使用支持 `agent_settled` 的 Pi（实测 1.11.0）。

1. 在主会话运行 `awm list` 确认编号。例如主会话为 1，工作会话为 2、3。
2. 在两个工作会话分别输入 `/awm-worker 1` 并确认。**主会话可以发起使用工作会话现有工具和权限的模型调用，并收到结果。** 请仅授权可信会话，审查者宜只开放读取工具。重启后需重新授权，`/awm-worker off` 停止接新任务。
3. 在主会话运行以下命令。每次创建任务都会返回编号，`collect` 使用该编号，不是会话编号。

```sh
awm team create dev
awm team add dev 2 3
awm run --team dev --author 2 --review "修复折扣计算并检查舍入边界"
awm collect 1 120
awm parallel dev "独立检查边界条件，不修改文件"
awm collect 2 120
awm jobs
```

`run` 默认由第一个空闲、已授权的工作会话领取；`--author` 限定执行者。`--review` 需要另一会话审查，最多返修并复验一次。`parallel` 为每个其他团队成员分配相同任务，适合独立只读检查。没有接单的成员会让任务保持 `pending`；等待超时不取消任务。`awm cancel <编号>` 停止后续调度，不中断或回滚已开始的操作。任务仅存内存，每个主会话最多保留 12 项，关闭主会话后清除。Pi 自身的会话历史仍按其配置保存。

其他 Agent 可在空闲时用 `awm claim <主会话编号>` 主动领取，用 `awm finish <assignment> done|retry|fail "结果"` 交回公开摘要（最多 4096 字节，`retry` 仅供审查者使用）。这些命令不注入终端输入。

### 其他五种 CLI 的专用工作窗格

运行 `awm worker-path native` 取得工作脚本路径。在“添加 AI”中选择自定义命令，启动和恢复命令都填写：

```text
node "工作脚本绝对路径" codex "Codex 可执行文件绝对路径"
```

第二个参数可为 `codex`、`claude`、`gemini`、`copilot` 或 `opencode`。使用可信的原生可执行文件，或与名称匹配的 Node 入口（如 `gemini.js`），不用 `.cmd`、`.bat` 或 shell 字符串。只支持本地工作区。通过 `awm open` 启动时自动跟随发起者；从侧栏独立启动时才需指定可信主会话并确认。按 Ctrl+C 停止。

这不是向现有交互式终端注入文字。工作窗格每次接单都以非交互模式启动一次 CLI，适合分析、审查和验算，不继承原聊天记录。使用该 CLI 的登录、模型和配置，可能产生费用。适配器使用只读、计划模式或受限工具参数，但不是操作系统沙箱。请先在可信目录完成登录和必要的目录信任设置；插件不会自动跳过信任确认。需实际修改文件时可指定有编辑权限的 Pi 作为执行者。

### 跨工作区授权

在同一 Tabby 窗口的目标会话运行 `awm status` 查看编号，再在发起会话运行 `awm link 5`。核对 Tabby 弹窗显示的两个会话及目录，25 秒内明确允许；默认取消。`awm links` 查看授权，任一方可用 `awm unlink 5`（填写对方编号）撤销。关闭任一会话也会解除授权。

授权仅在两端之间生效，可用 `status`、`send`、`reply` 和 `awm run --author 5 "检查接口兼容性"`。接单仍需单独启用工作会话。不会扩展 `list`、广播、团队、自动选人、跨窗格管理或 `arw` 权限。撤销停止后续调度，不回滚已开始的操作或删除已收到的消息。

## License

[MIT](LICENSE)

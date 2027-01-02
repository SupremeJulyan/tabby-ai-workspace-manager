# ai-workspace-manager for Tabby

[简体中文](README.md) | [English](README.en.md)

Add any local, WSL, or SSH workspace to AI workspaces. AI terminals automatically locate the associated project without manual workspace prompts or installing an AI CLI on the remote host. Manage workspaces in Tabby with file browsing and editing, rich previews, file transfers, and Git operations.

Package: `tabby-ai-workspace-manager` · Version: `0.4.1` · [Changelog](CHANGELOG.md)

![Workspace overview: remote hosts, workspaces, AI sessions, editor, main terminal, and AI terminal panes](docs/images/demo.png)
![Git change review: change groups, side-by-side diff, review note, and send to AI session](docs/images/demo2.png)
![AI CLI presets: Codex, Claude Code, Pi, Gemini CLI, and custom configuration](docs/images/demo3.png)
![Layout and small-screen mode: file/AI terminal layout, open-file limit, and pane proportions](docs/images/demo4.png)

## Installation

Verified with Tabby 1.0.238, Node.js 22+, npm, and Git. Install and sign in to your AI CLI separately.

1. Download `tabby-ai-workspace-manager-0.4.1.tgz` from [GitHub Releases](https://github.com/SupremeJulyan/tabby-ai-workspace-manager/releases). If the release is pending, run `npm ci --ignore-scripts` and `npm run pack:plugin` in the source directory for this version. The package is written to `artifacts/`.
2. Open **Settings → Plugins → Open Plugins Directory** in Tabby, then run in that directory:

   ```sh
   npm install --omit=dev --legacy-peer-deps /absolute/path/to/tabby-ai-workspace-manager-0.4.1.tgz
   ```

3. Fully quit and restart Tabby.

Use `arw` on macOS and Linux; use `arw.cmd` from Windows PowerShell. WSL AI terminals on Windows require Windows Node.js on PATH.

For a positional argument starting with a hyphen, quote the separator in PowerShell, for example `arw.cmd write file.txt '--' '-text'`.

## Quick start

1. Open a local or WSL terminal, or connect over SSH; the sidebar shows its workspace.
2. Browse to your project and click **↑** next to the path to save it as a workspace. Local, WSL, and SSH workspaces can all be added to AI workspaces.
3. Codex and Claude are provided by default, with their corresponding maximum-permission flags in both startup and recovery commands. The first entry is the default AI for workspaces. Choose a shared launch shell and modify or add entries in **Tabby Settings → AI Workspace Manager**. When adding an AI, choose a preset for Codex, Claude Code, Gemini CLI, OpenCode, GitHub Copilot CLI, or Pi, or start from a blank custom entry. Presets fill in maximum-permission arguments and can be edited before saving. Each AI has a startup command, recovery command, and proxy, and commands may use a PATH name or full path with arguments. A custom AI from the legacy configuration is retained as the first entry.
4. Select a saved workspace to choose an AI. Workspaces without an explicit choice use the first configured AI; explicit choices are saved per workspace. Click **AI** to launch it, automatically associated with the correct workspace location.

Install and sign in to the AI CLI in the environment that runs it (local or the selected shell/WSL); the SSH host does not need an AI CLI. Remote AI terminals run locally and use ARW to access their bound remote workspace, with no manual workspace prompt or remote-path setup.

## Workspace management

- Expand **Remote Hosts** at the top of the sidebar and click **+** to open Tabby's SSH profile editor. Logins are grouped by host address. Click a single-login host or a login to switch to its tab or open one if needed. Use the arrows to expand lists and right-click a custom login to edit it. The last 10 directories for each profile are kept locally.
- Edits and deletions of custom SSH profiles apply directly to Tabby. Imported profiles are read-only and can still be used to connect.
- Manage, save, and switch between local, SSH, and WSL workspaces.
- Remember each tab's browsing directory, expanded folders, and Git view.
- Expand folders, complete paths, and locate the terminal's current directory. Selecting a saved workspace opens its dedicated terminal or switches back to its existing session.
- Within a tab, workspaces using the same SSH profile share one connection. Each workspace opens its own shell and runs `cd` to enter its directory. After a connection loss, reconnecting one pane reopens the other affected shells. Manually disconnected panes stay disconnected. Processes and temporary variables from the previous shells are not restored.
- Use native Linux paths in WSL workspaces, with the source terminal's distribution, user, and environment settings.
- Resize the sidebar, with fonts and colors following Tabby settings.

## File editing and previews

- Browse the file tree with automatic and manual refresh.
- Edit with CodeMirror 6 and switch modes with the **Preview / Edit** toolbar button. Double-click to select a word. Includes syntax highlighting, folding, multiple cursors, automatic indentation and regular-expression find and replace.
- Suggestions appear as you type. Use the arrows to select, **Tab / Enter** to accept and **Esc** to dismiss. Try `log` in JS/TS or `main` in Python. Press **Tab** to move through snippet fields.
- Suggestions include keywords and words in the current file and other open files in the same workspace. Type `./` or `../` inside quotes for relative paths. Syntax parsing and completion are disabled for files of 1 MiB or more.
- Use **Ctrl+D** to select the next occurrence, **Alt+Shift+↑/↓** to add a cursor, **Ctrl+/** to toggle comments and **Ctrl+G** to jump to a line.
- Review external modification conflicts when saving, and keep local edits if a save fails.
- In local and WSL workspaces, choose **Upload to…**, select an SSH host and account, and enter a remote directory (Tab to complete). You can still drag files in from the system file manager. SSH drag uploads and **Download to…** require SFTP.
- Copy, cut and paste across local, WSL and SSH workspaces (Ctrl+C, Ctrl+X, Ctrl+V). Confirm the destination when pasting. Cancel keeps the selection pending. Choose **Cancel paste** in the context menu or press Esc in the tree to clear it. Transfers between SSH accounts use a temporary local directory. Cross-system cuts require sha256sum on the remote host and preserve the original on verification failure.
- Restore editor, preview, and diff tabs, including unsaved content, with Tabby's tab recovery.

| Preview type | Features |
| --- | --- |
| PNG, JPEG, GIF, WebP, BMP, SVG, ICO, AVIF, TIFF | Zoom, fit, browse images in the same folder |
| PDF | Pages, jump, zoom, open password-protected documents |
| Markdown | Source editing, live preview, relative workspace images |
| CSV / TSV | Delimiter selection, headers, filtering, pagination, source view |

Remote image and PDF previews require SFTP.

## Layouts and small screen mode

- Choose tiled or stacked layouts separately for files and AI terminals, and adjust pane proportions.
- Switch between stacked pages while other sessions remain active.
- Enable **Small screen mode** in **Tabby Settings → AI Workspace Manager → Layout**. It takes effect immediately after saving.
- Small screen mode provides three full-area views: **sidebar and files, main terminal, and AI terminals**. Switch using the three buttons at the top while sessions keep running.

## Git

- Discover repositories in the current directory and its subprojects across local, SSH, and WSL workspaces.
- View changes and side-by-side or unified diffs; stage, unstage, commit, and confirm before discarding changes.
- View commit history and upstream synchronization status, and switch local branches.
- Initialize repositories, clone projects, fetch, fast-forward pull, and push.
- Open files in **Merge conflicts**, resolve and save them, then click the check mark to stage each resolution. Bulk actions skip unresolved files.

## AI terminals

- Configure multiple AI startup commands, recovery commands, and HTTP/HTTPS proxies. Choose a preset or a custom command and set a display name such as “Codex Internal”. Leave it blank to use the executable name. Each workspace remembers the configuration ID, so renaming it preserves the selection.
- Selecting a Codex, Claude Code, Gemini CLI, OpenCode, GitHub Copilot CLI, or Pi preset first checks for an existing command. If it is missing, the plugin installs only one of six fixed official npm packages into its own user directory. It never overwrites an existing install, runs user commands, changes default npm configuration, or elevates privileges. WSL environments must install the CLI separately inside WSL.
- Open up to 9 AI terminals at a time, with collapse, restore, and close controls in the same tab.
- **AI sessions** lists AI terminals by workspace across the current window and shows a truncated preview of the most recently submitted prompt, filtering sensitive text and commands. Clicking a session switches to its workspace and focuses the existing pane, even if collapsed or stacked, without opening a new terminal. The pending input count stays visible when the list is collapsed.
- Pi, Codex, Claude Code, and Copilot can report status via OSC 7501. Native OpenCode sessions use a bundled TUI plugin unless `OPENCODE_TUI_CONFIG` is already set. The plugin is not injected into WSL. Narrow OpenCode panes scroll horizontally to avoid crashes at very low column counts. The plugin answers OSC 7501 support queries for AI panes; Pi also receives `PI_PROGRAM_STATUS` automatically. Gemini CLI is recognized through the status icons in its dynamic window title. States include Working, Needs input, Idle, Done, and Failed. Needs input reflects dialogs or sign-in requests reported by the tool, not analysis of chat text. Other CLIs, missing reports, or disabled reporting show Unknown.
- Keep each AI terminal associated with its workspace when switching the sidebar.
- Local and WSL AI terminals start at the selected workspace path. SSH AI terminals run locally and use ARW to bind to and access the selected remote directory. No extra local workspace prompt or remote AI CLI installation is needed; install and sign in to the AI CLI in the environment that launches it.
- Continue previous sessions with Tabby's tab recovery and AI CLI recovery arguments.
- Browse and edit workspace files, search content, execute commands, and operate Git through ARW.
- View ARW operations, status, and errors in **Remote operations**, and retry forwarding after a remote connection failure.
- Click the stop icon beside **Running** to stop that call. The CLI returns exit code `130` and error code `ARW_ABORTED`. Completed changes remain in place. Terminal mode sends Ctrl+C. SSH workspaces use `setsid` to stop the command's process group. Check for remaining processes if `setsid` is unavailable or a process detached from the group.
- In a diff view, add optional review notes, then copy the review task or paste it into an idle or completed AI session. The task includes the workspace, file, diff scope, and patch. Paste inserts the task at the cursor and focuses the target pane without submitting. Check any existing draft before pressing Enter to send.
- Filter **Remote operations** by **With diff** to compare a snapshot with the current file. Restore checks for further edits after `write` or `edit` and refuses to replace a recreated path after deletion. Snapshot actions require the original forwarding session.
- At a local or SSH shell prompt, click the terminal button next to the workspace heading. This hides the workspace list. Click **AI** to start an assistant. Running `arw exec "pwd"` in that pane sends the command directly to the original shell, retaining its current directory and environment. Turning the mode off restores the list and revokes the terminal connection. Check the result when `completionKnown: false` appears because interactive shells do not reliably report exit codes.

## ARW CLI

Use `arw` directly in a workspace's AI terminal to work with its project:

```sh
arw workspaces
arw list src
arw read README.md --head 40
arw find-text TODO src
arw exec "git status --short"
arw upload ./local-file remote-directory
arw download remote-file ./local-directory
```

Use `create_file PATH` and `create_dir PATH` to create files and directories, and `delete PATH --force` to skip the backup. Use `--json JSON` or `--json-file FILE` for batch `list` and `read`, `find-text` filters, and `edit` replacements. `write PATH TEXT` replaces the file by default; use `--append` to append. `exec` returns JSON by default and `--raw` prints streams. For portable multiline commands, use a UTF-8 script file with `arw exec --file SCRIPT` (LF line endings are recommended) to avoid local shell quoting differences. In other terminals, select a target with `--id ID`. Run `arw COMMAND --help` for usage.

In a Tabby SSH workspace, remote file arguments such as `arw list '~/project'` use the remote account's home directory. Quote the argument to prevent the local shell from expanding `~` first. `arw exec 'cd ~/project && pwd'` also supports simple, unquoted `~/` paths. Use absolute remote paths in complex commands. Workspace boundaries and symbolic link checks still apply.

## AWM CLI

**Multi-agent collaboration is off by default.** Turn on **Enable AI collaboration (AWM)** under **Tabby Settings → AI Workspace Manager → AI collaboration**, then open new AI terminals to delegate tasks, run parallel checks, request independent reviews and collect results. Cross-workspace collaboration requires separate approval.

The switch saves automatically. Turning it off disconnects collaboration immediately without stopping or undoing work already underway. Open new AI terminals after re-enabling it.

`awm` is a separate AI session collaboration command, independent of `arw`, and works only inside a Tabby AI pane. It communicates over the current window's local IPC with a random token per session. Messages stay in an in-memory inbox and are never written to the terminal, submitted with Enter, or executed as commands. By default only sessions in the same workspace can message each other. Output is JSON.

```sh
awm list
awm status 2
awm send 2 "Please check the login flow"
awm inbox
awm reply 1 "Found the issue"
awm wait 30
awm focus 2
awm broadcast "Please check the login flow too"
awm open codex
awm close 2
awm task create --to 2 "Check the login flow"
awm task list
awm task done 1
awm team create core
awm team add core 1 2
awm team list
```

`awm send 2 -` reads UTF-8 text from standard input. `awm inbox --read` marks messages as read. `awm open` opens a new AI pane in the caller's workspace, and `awm close` can only close another session. Tasks and teams stay in memory and are scoped to the workspace. `awm` has a separate entry point and permissions from `arw`; it cannot read or write files or execute commands.

### Opt-in automation

Ask the leader to launch a configured Pi peer by name and delegate a check. `awm open DeepSeek` automatically attaches the Pi extension and binds the new pane to the caller, without entering a session ID or confirming in the child. Dedicated native workers also follow their creator. This uses the child’s own permissions and model budget. The binding does not survive recovery, cross workspaces or allow recursive delegation. Use `/awm-worker off` to stop Pi polling. Messages and `task create` never wake an agent.

The CLI installs `~/.agents/skills/awm-cli/SKILL.md` without overwriting existing skills or editing projects. `awm guide` prints the guide, `awm agents` lists configuration names, and `awm workers` lists recently polling idle workers for this leader, not ordinary chats. Native Pi and Claude receive additive startup guidance unless opted out.

Only for **manual enrollment** of an existing Pi session, run `awm worker-path` and use the printed absolute path in the Pi worker's startup and recovery commands: `pi -e "extension-path"` and `pi --continue -e "extension-path"`. Use Pi with `agent_settled` support (tested on 1.11.0).

Check IDs with `awm list`. In workers 2 and 3, enter `/awm-worker 1` and confirm **only if you trust leader 1 to initiate model calls with that worker's tools and permissions and receive results**. Prefer read-only reviewer tools. Consent is session-only; `/awm-worker off` stops polling. In the leader:

```sh
awm team create dev
awm team add dev 2 3
awm run --team dev --author 2 --review "Fix discount rounding and check edge cases"
awm collect 1 120
awm parallel dev "Independently check edge cases without modifying files"
awm collect 2 120
awm jobs
```

Use the returned job IDs for `collect`. The first eligible idle worker claims `run` unless `--author` pins execution. Independent review allows one fix and recheck. Parallel work targets every other teammate; absent workers leave work pending. A timeout does not cancel. `awm cancel <id>` stops scheduling, not active model calls or edits. The leader retains up to 12 jobs in memory until it closes; Pi history follows Pi settings. Other agents can pull with `awm claim <leader-id>` when idle and return public results via `awm finish <assignment> done|retry|fail "summary"` (4096 UTF-8 bytes; retry is for reviewers only).

### Dedicated local workers for other CLIs

Run `awm worker-path native`. In Add AI, use `node "absolute-worker-path" codex "absolute-path-to-codex"` for startup and recovery. Choose `codex`, `claude`, `gemini`, `copilot` or `opencode` and a trusted matching native executable or Node entry such as `gemini.js`, not a shell shim. Only independently launched panes require entering a trusted leader ID and typing `YES`. Ctrl+C stops the worker.

Each assignment starts a fresh non-interactive CLI process for analysis or review, not a turn in an existing chat. Account settings and costs apply. Restricted tool flags or plan mode are not a sandbox. Authenticate and trust the local directory yourself first. Use an edit-enabled Pi worker for changes.

### Cross-workspace consent

Within one Tabby window, obtain the target ID with `awm status`, then request `awm link 5` from the other pane. Check both identities and directories in Tabby's native dialog. Consent defaults to cancel and expires after 25 seconds. `awm links` lists approved peers. Either side can `awm unlink <peer-id>`, or close its pane to revoke access.

Only explicit status, send, reply and `awm run --author 5 "Check API compatibility"` cross the boundary. Worker consent is still required. Lists, broadcasts, teams, automatic selection, pane controls and `arw` permissions are not extended. Revoking stops scheduling but does not undo work or recall messages.

## License

[MIT](LICENSE)

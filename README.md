# Kairo

![Kairo chat with an agent that split a refactor into three tasks, each in its own worktree](docs/assets/kairo-chat.png)

_A chat that handed a refactor to three tasks (an opt-in feature): one done, one working, one waiting for approval. Demo data with a fixture agent._

Kairo is a local desktop app for coding agents. Run Codex, Claude, OpenCode, Pi or another installed agent in a normal terminal, or chat with Claude directly in Kairo, switch between tabs, and review Git changes beside your work. Opt in to an experimental tool server and an agent can also split a big job into tasks that run in their own Git worktrees while you watch. It is deliberately small: few controls, with rare actions kept in the command palette.

Kairo manages projects, chats and their terminal sessions. Each agent CLI owns its models, authentication, conversation and approvals. There is no built-in model engine or API-key settings page. Chat and delegation talk to the agent you already have installed.

## Built with

Kairo uses **TypeScript, React and Electron**, with a Node.js backend. Vite builds the desktop interface and backend, xterm renders terminals, node-pty runs interactive shells, and better-sqlite3 stores project, chat and session metadata. Chats speak the [Agent Client Protocol](https://agentclientprotocol.com) (ACP) through its official SDK. Git operations use the installed Git CLI.

The desktop build compiles the TypeScript backend to JavaScript before launch. Node.js remains a runtime requirement; `KAIRO_NODE_EXECUTABLE` can select its executable.

## Run locally

Requirements: macOS, Git, Node.js 24.21+ and pnpm. Install an agent CLI to create agent sessions; plain terminals do not require one. Chat with Claude needs the Claude CLI installed and signed in.

```sh
pnpm install
pnpm desktop:dev
```

For a production build and local preview:

```sh
pnpm desktop:build
pnpm desktop:preview
```

Kairo currently runs from source. Installers, signing and release distribution are not configured.

## Projects and chats

1. Select **Add folder** in the sidebar (or **Open project folder** in the command palette) and choose a local folder. It becomes a project.
2. Select **New chat** (Cmd/Ctrl+Shift+N, or the **+** next to a project). Name it, pick a project or **No project (this computer)**, choose where it runs, and pick an agent or **Kairo chat (choose the agent in the chat)**. Starting ref and branch name are under **Advanced**.
3. In a chat, use **New agent** for another agent tab and **Terminal** for a plain shell. Every tab in a chat shares its folder, files and Git state.
4. Select **Open agent terminal** for a stopped session. Kairo runs the CLI in an interactive shell.

A chat runs in one of three places:

- **Project folder (shared with its other chats)**: the project's own checkout. Several chats can share it; they see the same files and branch but not each other's conversation.
- **New Git worktree**: an isolated checkout on a new branch, so its changes cannot collide with another chat's. This needs a Git project.
- **Existing worktree**: a worktree you already have.

A chat with no project gets a private empty folder. The agent picker lists the agents it finds installed. **Add another agent…** shows the full 45-agent catalog, with installation guides for missing ones. Install the CLI yourself and return to Kairo; the list updates when the window regains focus. Kairo does not install agents for you.

The sidebar lists chats with pinned ones first, then by most recent activity, and can be filtered to one project or to chats with no project. Each chat shows its status: working (with how long), **Needs you** when an agent waits for approval, or idle. For terminal agents the status is inferred from output: a terminal that goes quiet on an approval-style prompt counts as waiting. This is a heuristic, not a signal from the agent; output right after your own keystrokes is treated as echo. Switching tabs keeps their processes running and preserves terminal screens and scrollback. Exit the agent to return to the same terminal's prompt. Ctrl+Z suspends a foreground agent; `fg` returns to it. The right sidebar contains **Files** and **Review**.

## Chat with an agent

Start a chat with **Kairo chat (choose the agent in the chat)**, or type in the message box of a chat with nothing running. Claude and Codex chat in Kairo; other agents still run in terminals, and a message to one says so instead of being lost.

Kairo starts the agent through its ACP adapter and shows the conversation as it streams, with tool calls, permission requests and **Stop**. A permission request appears as a card with the agent's own options. Below the message box are the pickers for the agent's permission mode (Manual, Accept edits, Plan, Auto, Bypass permissions) and model; your choices are remembered per chat, and the pickers appear straight away because Kairo remembers the settings the agent offered last time. Typing `/` lists the agent's slash commands, and for Claude Kairo adds `/plan`, `/auto`, `/accept-edits` and `/manual` as mode switches.

The first start can take a minute or two while the adapter is fetched with `npx`; with the Claude CLI installed Kairo runs that instead of downloading its bundled copy, which is much smaller and faster. Chat history is stored in SQLite, and the agent's conversation is resumed after a restart once a message has been sent in it.

## Delegating to tasks

This is **off by default**, because agents such as Claude already split work on their own. Switch on **Agent orchestration** in Settings → General (or start Kairo with `KAIRO_ORCHESTRATOR=1`) and every chat's agent is given a small local tool server, named `kairo`, so it can hand work to other chats:

| Tool                        | What it does                                                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `delegate_task`             | Starts a task in a new chat. Options include role, agent, model, effort, permissions, wait or async, a timeout and a retry key. |
| `task_status`               | Reports a task's status and summary, and can wait for it.                                                                       |
| `task_send`                 | Sends a follow-up to a task, or interrupts it with a new instruction.                                                           |
| `task_cancel`               | Stops a task, or drops it while it is still queued.                                                                             |
| `orchestrator_capabilities` | Lists the agents that can take tasks and the limits.                                                                            |
| `ask_user`                  | Asks you a question in the chat and waits for the answer.                                                                       |

Inside a Git project each task gets its own worktree on a new branch from the chat's branch, so parallel tasks cannot overwrite each other; elsewhere a task works in the chat's folder. Tasks appear nested under their chat in the sidebar and as cards in the chat. A task that needs approval shows **Needs you** with the agent's options on the card, and a wait ends early when that happens, so the agent can tell you. At most four tasks run at once and the rest queue. A task's own chat gets no tools, so tasks cannot start more tasks.

Each agent session gets its own token for the tool server, which only listens on the loopback interface and stops working when that session ends. Merging a task's branch back is up to you. Claude and Codex can take tasks. Tasks still running when Kairo's background process restarts are marked interrupted. The design is described in [the orchestrator notes](docs/internals/orchestrator.md).

## Worktrees and project setup

New worktrees start from committed files. Chat names derive unique `kairo/<chat>-<suffix>` branches, with an optional override. Choose a starting branch or commit from the searchable ref field. Kairo uses the project's base branch, a locally known remote default, or the primary checkout's branch/`HEAD`. A missing base branch must be corrected in **Project setup**. **Refresh remote refs** explicitly fetches; creation otherwise stays local.

The first time a project's new worktree would miss git-ignored `.env*` files, the dialog offers to copy them and remembers the choice. Each project has its own settings: a setup script, other ignored paths to copy, and a base branch. Edit them with **Project setup** from the command palette (Cmd/Ctrl+J). Copies come from the primary checkout and belong independently to the new worktree. Tracked paths, symlinks, escapes, missing files and existing destination files are refused. Copying is bounded to 10,000 files / 256 MB; use scripts for larger preparation. Dependencies remain independently installed rather than symlinked.

The setup script runs only when a new worktree is prepared, with `/bin/sh -e` in the worktree and `KAIRO_SOURCE_DIR` and `KAIRO_WORKSPACE_DIR` identifying both directories. Output retains its latest 32,000 characters. Scripts have a ten-minute limit and must finish; run development servers in ordinary terminal tabs. Setup scripts currently require macOS or Linux.

Preparation continues in the background through checkout, copying and setup. Navigate elsewhere while it runs, or select its progress row to cancel. Failure or cancellation keeps created files. **Retry preparation** uses the latest project settings and skips files already copied; an optional agent starts only after preparation succeeds. A restart records interrupted preparation and offers recovery without rerunning scripts automatically.

New managed worktree paths end in the project's folder name, inside a chat directory. Existing worktrees keep their locations. Worktrees remain ordinary Git checkouts usable from external tools. Selection, app focus and explicit refresh reconcile branch metadata and label missing directories unavailable without deleting history.

## Closing, archiving and deleting

**Close** (tabs) stops a terminal; closing an agent tab keeps its conversation identity and moves it to **Settings → Closed agent tabs**. **Archive** (chats) closes all its terminals and hides it while keeping files, branches, history and agent identities; restore it from **Settings → Archived chats**. Restoring does not launch tabs. **Delete** (chats) removes the chat and its history. Its folder is removed only with the last chat that uses it: a Kairo-managed worktree goes through `git worktree remove`, which Git refuses while staged, unstaged, untracked or ignored files, or unmerged commits remain, and the branch is always kept. A project folder is never deleted. **Delete project** removes a project's chats by the same rule and forgets the project.

Right-click a chat to rename, pin/unpin, archive or delete it. Right-click a project for New chat or Delete project. Shift+F10 opens the same menu from a focused row. The command palette (Cmd/Ctrl+J) lists the same actions for the selected chat, plus Project setup, Open project folder, Settings and theme. Pins, names and last selected tabs persist in SQLite.

Right-click an agent tab to rename or close it; right-click a plain terminal tab to close it. Closing an agent tab stops its terminal and keeps its metadata and the agent's own conversation history. Restore it from **Settings → Closed agent tabs**, where it can also be deleted; deleting session metadata does not delete files or CLI history.

On macOS Kairo also puts an icon in the menu bar, with **Open Kairo** and **Quit Kairo**. The active agent session is reopened on startup. Codex and OpenCode conversation IDs are captured from their local metadata stores, matched to the chat's folder and launch time. Ambiguous matches are refused instead of choosing a global “last session.” When matching agents share a directory, Kairo keeps previously captured IDs but does not assign new ones automatically; use the CLI’s conversation picker for recovery. Automatic identity capture is limited to Codex and OpenCode; other agents use their own history/resume controls and may need a new Kairo session after restart.

## Files and review

**Files** provides a lazy directory tree, filename search and a read-only text preview that refreshes on its own. Kairo has no built-in editor: **Open in Cursor** (macOS) opens a file, from Files or from a diff, in your editor. Binary files and files over 1 MB cannot be previewed.

**Review** lists changed paths and loads the selected diff in unified or split view. Task scope shows changes since the chat's starting commit, including agent-created commits. Working-tree scope includes staged, unstaged and untracked changes. The visible panel refreshes independently of terminal output. File lists and diff rows are virtualized.

**Settings** has four tabs: General (appearance and agent orchestration), Archived chats (restore or delete), Closed agent tabs, and Keyboard shortcuts.

## Keyboard shortcuts

| Shortcut           | Action                                  |
| ------------------ | --------------------------------------- |
| Cmd/Ctrl+Shift+N   | New chat                                |
| Cmd/Ctrl+J         | Jump to a chat or tab, or run a command |
| Cmd/Ctrl+P         | Quick open file                         |
| Cmd/Ctrl+backquote | Show or hide the terminal               |
| Cmd/Ctrl+Shift+E   | Files                                   |
| Cmd/Ctrl+Shift+D   | Review                                  |
| Cmd/Ctrl+Shift+B   | Toggle the sidebar                      |
| Cmd/Ctrl+F         | Find in a terminal                      |
| Cmd/Ctrl+K         | Clear a terminal                        |
| Cmd/Ctrl+0, +, -   | Reset, increase or decrease page zoom   |

Escape inside a terminal is delivered to the CLI. Tab bars support arrow-key navigation. Dialogs contain focus and return it when closed.

## Data migration

Kairo used to have workspaces that you created before starting agents in them. The first launch of this version turns every workspace into a chat in its project, keeping its history, terminals and agent sessions. Before any database upgrade Kairo saves a copy next to the database as `<database>.backup-v<old version>-<timestamp>`. To go back, quit Kairo, stop its background process and put the backup in place of the database; older builds cannot open the upgraded one. Details are in [Projects and chats](docs/internals/projects-and-chats.md).

An even earlier version had a built-in model engine with its own chat records; opening the database removes those legacy records. Agent CLIs' own conversations and credentials are never touched.

## Development and verification

```sh
pnpm check
pnpm test
pnpm desktop:build
node scripts/verify/daemon-e2e.mjs
```

Set `KAIRO_ACP_AGENT` to a JSON array such as `["node","dist/infrastructure/acp/fixture-agent.js"]` to chat with a small fixture agent instead of the real adapter; the chat and delegation tests use it, so they need no agent or provider usage. `scripts/verify/control.mjs` launches an isolated app with fixture agents so a change can be driven and screenshotted like a user would.

An additional **opt-in, experimental** smoke exercises installed, authenticated Codex and OpenCode:

```sh
node scripts/installed-agent-smoke.mjs
```

It sends small proof tasks to real agents and can consume provider usage. `KAIRO_NATIVE_CODEX_MODEL` and `KAIRO_NATIVE_OPENCODE_MODEL` override the test models without modifying CLI configuration; otherwise the CLIs use their configured models. `KAIRO_NATIVE_OUTPUT` selects the evidence directory. Native CLI trust, model availability and authentication can affect the run; a complete installed-agent workflow/restart pass is still pending verification.

`node scripts/desktop-benchmark.mjs` measures fresh launches and painted session switching with 24 chat/session records and fixture CLI terminals. `KAIRO_BENCH_RUNS` controls sample count; `KAIRO_BENCH_OUTPUT` selects the report directory. Stage measurements separate Kairo-owned RSS from shells/agents, and include noisy output and three open/close recovery cycles. `KAIRO_BENCH_EMPTY=1` measures idle startup and memory. Shared pages may be counted repeatedly. Compare compatible terminal-desktop revisions only.

Orca-derived catalog metadata is attributed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

# Kairo: guide for coding agents

Kairo is a small local desktop app (macOS-first) for coding-agent terminals. You open projects,
start chats in them (in the project folder or a new Git worktree), run agent CLIs
(Codex, Claude, OpenCode and 40+ more) in real terminals, and review Git changes beside them.
Each agent CLI owns its models, authentication, conversation and approvals.

Stack: TypeScript (strict, ESM), React, Electron, Vite, a Node.js backend, xterm.js + node-pty,
better-sqlite3, and the installed `git` CLI. Node 24.21+ and pnpm are required (see `.nvmrc`).

## Commands

```sh
pnpm install            # postinstall makes node-pty's spawn-helper executable
pnpm desktop:dev        # run the app: renderer hot-reloads, main/preload/backend changes restart it
pnpm check              # typecheck (tsc --noEmit)
pnpm test               # build to dist/ then run node --test on dist/**/*.test.js
pnpm format:check       # prettier (pnpm format to fix)
pnpm desktop:build      # production bundle into out/
```

`dist/` and `out/` are build outputs and are gitignored. Rebuild after changing `src/` before
running anything that loads them, such as the Electron smoke scripts.

## Layout

- `src/domain`: plain types (`TaskWorkspace`, `TerminalSession`, `WorkspaceTerminal`).
- `src/infrastructure`: everything that touches the outside world.
  - `agents`: the 45-agent catalog, install discovery, native-session capture and resume args.
  - `terminal`: PTY management and the working/waiting/idle activity inference.
  - `acp`: Agent Client Protocol chat sessions (agent child process, handshake, event mapping).
  - `persistence`: the SQLite store for projects, chats, sessions and chat history.
  - `repository`, `workspaces`: Git worktrees and their preparation.
  - `tools`: read-only review (`workspace-review`) and file browsing (`workspace-files`).
- `src/interface/desktop`: the app shell.
  - `main` (Electron main process), `preload`, `backend` (Node child process), `renderer`
    (React UI, one `style.css`), `shared` (types shared across the process boundary).
- `docs/`: internal design notes, indexed in `docs/README.md`. Read the relevant page before big
  changes.

## How a request travels

Renderer calls `window.kairo.<method>` → preload → Electron main → backend child process over
JSON lines → `terminal-runtime.ts`. Adding a method means touching all of these:

1. `src/interface/desktop/shared/terminal-api.ts`: the type.
2. `src/interface/desktop/preload/index.ts`: the `invoke` wiring.
3. `src/interface/desktop/main/index.ts`: `handle("channel", "method")`.
4. `src/interface/desktop/backend/protocol.ts`: add the method to the allowed set.
5. `src/interface/desktop/backend/terminal-runtime.ts`: the `handle` switch.

Only the main window is trusted for IPC. Keep it that way.

The backend runs as a detached daemon (`backend/daemon/`): a Unix socket `daemon.sock` in the state
directory, a token file, and an ownership lock `daemon.lock`. The app connects through
`main/daemon-launcher.ts`, which starts the daemon if needed and replaces one from another build
once it is idle. Quitting the app leaves the daemon running while agents or terminals are running.
`KAIRO_BACKEND=stdio` runs the old child-process backend instead; the verify harness does that unless
launched with `--daemon`. Changing the wire format means bumping `DAEMON_PROTOCOL_VERSION`.

## Chat and data model

- A project holds chats; a chat (table `chats`) has a `project_path` or none, and several chats can
  share a folder. Code still calls a chat a workspace (`TaskWorkspace`, `workspaceId`). Read
  `docs/internals/projects-and-chats.md` before changing either. `kind` still describes the folder
  (folder, checkout, worktree).
- Chat history is `chat_events`, an append-only journal keyed `(chat_id, seq)`. Store finished
  items only, never streamed deltas. ACP has no replay cursor, so this journal is the source of truth.
- `localStorage` is for UI-only preferences (theme, widths, collapsed sections). Anything the
  backend or a future daemon needs goes in SQLite.
- The `kairo` MCP tool server (`src/infrastructure/orchestrator`) is off unless switched on in
  Settings or by `KAIRO_ORCHESTRATOR=1`; its tests switch it on directly. Task cards and nesting
  show only when a chat has tasks.
- Schema changes are numbered migrations tracked by `PRAGMA user_version` in
  `sqlite-terminal-session-store.ts`. Add a migration instead of an ad hoc `ALTER TABLE` check, and
  add a test that opens a legacy database.

## Conventions

- Imports use the `.js` extension (NodeNext ESM), even for `.ts` sources.
- Prettier: 100 columns, double quotes, trailing commas. Run `pnpm format:check` before finishing.
- Tests sit next to the code as `*.test.ts` and use `node:test` with `node:assert/strict`.
- Commit messages follow Conventional Commits (`feat:`, `fix:`, `docs:`, `refactor:`).
- Comments explain why, not what. Match the surrounding density.
- Never prune `.xterm*` or `.scrollbar` rules from `style.css` as "unused". xterm creates those
  classes at runtime, so they are absent from source; removing them leaves a black strip under the
  terminal.
- User-facing errors are full sentences; tests often match them by regex, so do not reword
  existing messages casually.

## Documentation

Most changes need no documentation update; the code can be read.

- `docs/internals/` holds one page per topic: decisions and their reasons, constraints that span
  components, and traps that are hard to discover from the source. Before adding a paragraph, ask
  what a maintainer would get wrong without it.
- Pages describe how things are now. When a decision changes, rewrite or remove the affected text;
  do not append a history or add numbered decision records.
- List new pages in `docs/README.md`.

## Testing notes

- Never touch the real state directory (`~/.local/state/kairo`). Tests and scripts use temp
  directories and `KAIRO_STATE_DIR`.
- Tests that need Git create a throwaway repo in a temp dir; see `workspace-review.test.ts`.
- To verify a UI change in the real app, run `pnpm build && pnpm desktop:build`, then use
  `scripts/verify/control.mjs` (run it with no arguments for the commands). `launch` starts an
  isolated app with fixture agents that you can click, read and screenshot; end with `cleanup`.
- `node scripts/verify/daemon-e2e.mjs` runs the daemon scenarios in the real app (daemon killed, quit
  and reopen, other-build replacement, idle stop) on fixture agents. Needs `pnpm build && pnpm desktop:build`.
- In zsh, call the harness through a function, not a variable:
  `c() { node scripts/verify/control.mjs "$@"; }`.
- Chat replies go over ACP (`src/infrastructure/acp`). Set `KAIRO_ACP_AGENT` to a JSON array such as
  `["node", "dist/infrastructure/acp/fixture-agent.js"]` to use the fixture ACP agent (it echoes;
  "ask …" requests permission, "fail …" errors) instead of the real Claude adapter.
- One test, `terminal-agent-discovery`, depends on which agent CLIs are installed on the host and
  fails on some machines. Check whether a failure is pre-existing before blaming your change.

## Boundaries and direction

- Terminals are the foundation: agents run as their normal interactive CLIs in a PTY.
- Kairo has no built-in model engine, API-key settings, or automatic agent delegation today.
- In progress: a chat mode that talks to agents through ACP, which here means Agent Client
  Protocol (UI to one agent), not Agent Communication Protocol. It uses the pinned
  `@agentclientprotocol/sdk` and starts with `@agentclientprotocol/claude-agent-acp`; Codex
  chats use `@agentclientprotocol/codex-acp` (profiles are in `acp-profiles.ts`; Codex sends a
  command's output in `_meta.terminal_output_delta`, not in `content`). Terminals stay
  PTY-based and fully working; chat is an additional mode.
- Not built: A2A-shaped tasks for hand-off between agents (`delegated_from` on sessions is the only
  groundwork).
- Reference implementations are checked out read-only under `~/Computer-Science/open-source/`.
  Use them for ACP handshake and journaling patterns; none of them implements A2A.
- Git operations shell out to `git` with `GIT_OPTIONAL_LOCKS=0` and literal pathspecs. Keep
  review code read-only so it never refreshes or locks the user's index.
- macOS is the primary platform (for example, "Open in Cursor" is macOS-only).

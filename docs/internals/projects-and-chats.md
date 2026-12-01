# Projects and chats

A **project** is a folder or Git repository the user added. A **chat** belongs to one project or to
none, and owns its conversation and its terminals. There is no workspace the user has to create
first: starting a chat picks where it runs. Terms are defined in [GLOSSARY.md](../../GLOSSARY.md).

## Where a chat runs

| Chat                        | `project_path` | `directory`                        | `kind`              | `managed` |
| --------------------------- | -------------- | ---------------------------------- | ------------------- | --------- |
| In the project folder       | the project    | the project folder                 | `checkout`/`folder` | 0         |
| In a new worktree           | the project    | `<state>/worktrees/…`              | `worktree`          | 1         |
| In an existing worktree     | the project    | that worktree                      | `worktree`          | 0         |
| No project                  | NULL           | `<state>/chats/<random>` (private) | `folder`            | 0         |
| A task sharing its parent's | the parent's   | the parent's folder                | the parent's        | 0         |

- Several chats can have the same `directory`. They see the same files, branch and running
  processes (a dev server's port, for example), but not each other's conversation. Nothing locks a
  folder to one chat; use a worktree when two agents must not touch the same files.
- A chat's plain shells belong to that chat alone, even when another chat shares the folder. They
  start in the chat's folder, except that a chat with no project opens shells in the home folder,
  because its private folder is empty.
- A delegated task is a chat with `parent_chat_id`. It is listed under its parent, never as a row
  of its own, and is in the parent's project even when it runs in its own worktree. See
  [Orchestrator](./orchestrator.md).
- Project settings (setup script, copied paths, base branch) are keyed by project path in
  `project_settings`; the setup script runs only when a worktree is prepared.

## Deleting

- A folder is removed only with the last live chat that uses it. A managed worktree goes through
  `git worktree remove`, so Git refuses when it has changes; a private chat folder is deleted; a
  project folder is never deleted.
- Removing a project deletes its chats by the same rule, then forgets the project.

## Names kept from workspaces

The database, the user interface and the docs say chat. The TypeScript type (`TaskWorkspace`), the
`workspaceId` fields, the `workspace:*` IPC channels and `TerminalDesktopApi` method names still say
workspace. Renaming them would touch every layer of the request path and the renderer for no change
in behaviour, and the coming sidebar work rewrites most of those call sites anyway. Read
"workspace" in code as "chat".

## The migration to chats

Schema version 13 turns every row of `task_workspaces` into one row of `chats` with the same id, so
`chat_events`, terminal sessions with their native resume ids, saved agent sessions, tasks and the
host (`local`) stay attached without rewriting them. The other tables are renamed in place:
`workspace_id` becomes `chat_id`, `registered_projects` becomes `projects (path, host_id)`,
`workspace_projects` becomes `project_settings`, `workspace_operations` becomes
`worktree_preparations` and `remote_workspaces` becomes `remote_chats`.

- A workspace flagged `chat`, or one whose repository is the `chats` folder next to the database
  (made before the flag existed), gets no project. Every other workspace, including a terminal-only
  one, becomes a chat in its repository's project, and that project is added if it was missing.
- A child with no project takes its parent's project.
- `terminal_sessions` is rebuilt because its foreign key named the old table, which needs
  `foreign_keys` off; `open` switches it on only after the migrations.
- The whole step runs in one transaction. Before any migration, `open` writes
  `<database>.backup-v<old version>-<timestamp>` next to the database with `VACUUM INTO`, which
  gives one consistent file including what is still in the WAL. A new, empty database is not backed
  up. To undo the migration, quit Kairo, stop the daemon, and put the backup in place of the
  database. An older build cannot open a version 13 database.
- The wire format changed when PTY agent sessions were removed, so `DAEMON_PROTOCOL_VERSION` is 3:
  an older daemon is replaced once idle. Schema version 14 drops the legacy `terminal_sessions`
  table, deletes `desktop_state.active_session`, and clears `session:*` `last_tab` entries while
  keeping chats, chat history, and plain terminal state.

## Traps

- Never find a chat by its folder: folders are shared. The one exception is adopting a prepared
  worktree (`managedChat`), where a managed folder has a single chat.
- A worktree is matched to its preparation by the path Git reports, which is the real path. A
  worktrees root behind a symlink (macOS `/var` → `/private/var`) never matches; tests use
  `realpath` on their temp directories for this reason.
- The migration recognises old chats by the `chats` folder next to the database, while the runtime
  uses `<state dir>/chats`. They are the same folder only because the database lives in the state
  directory.
- `projectPath` undefined means no project; `kind` still says what the folder is. Do not infer a
  chat's project from its folder.
- Migrations 1 to 12 live unchanged in `workspace-migrations.ts`. Tests build databases of older
  versions from them, so editing one silently changes what the legacy tests check.

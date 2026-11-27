import { basename } from "node:path";
import type Database from "better-sqlite3";

/**
 * The schema as it was while Kairo stored workspaces: the idempotent baseline for very old
 * databases, then numbered migrations 2 to 12. Version 13 (in the store) replaces these tables
 * with chats; this stays so any older database can still be brought forward, and so tests can
 * build a real database of any older version.
 */
export function migrateToVersion12(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS desktop_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS task_workspaces (
        id TEXT PRIMARY KEY, repository_path TEXT NOT NULL, directory TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL, branch TEXT, base_commit TEXT, managed INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, removed_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS terminal_sessions (
        id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES task_workspaces(id),
        agent_id TEXT NOT NULL, title TEXT NOT NULL, created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, archived_at INTEGER, native_session_json TEXT
      );
      CREATE INDEX IF NOT EXISTS terminal_sessions_workspace ON terminal_sessions(workspace_id);
      CREATE TABLE IF NOT EXISTS desktop_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  if (
    !(db.prepare("PRAGMA table_info(terminal_sessions)").all() as { name: string }[]).some(
      (column) => column.name === "last_started_at",
    )
  )
    db.exec("ALTER TABLE terminal_sessions ADD COLUMN last_started_at INTEGER");
  const columns = new Set(
    (db.prepare("PRAGMA table_info(task_workspaces)").all() as { name: string }[]).map(
      (c) => c.name,
    ),
  );
  for (const [column, type] of Object.entries({
    name: "TEXT",
    pinned: "INTEGER DEFAULT 0",
    archived_at: "INTEGER",
    last_tab: "TEXT",
    unavailable: "INTEGER DEFAULT 0",
  }))
    if (!columns.has(column)) db.exec(`ALTER TABLE task_workspaces ADD COLUMN ${column} ${type}`);
  db.exec(`CREATE TABLE IF NOT EXISTS workspace_projects (repository_path TEXT PRIMARY KEY, preferences_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workspace_operations (id TEXT PRIMARY KEY, operation_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS registered_projects (repository_path TEXT PRIMARY KEY, added_at INTEGER NOT NULL);`);
  for (const row of db
    .prepare("SELECT id, branch, directory FROM task_workspaces WHERE name IS NULL")
    .all() as { id: string; branch?: string; directory: string }[])
    db.prepare("UPDATE task_workspaces SET name=? WHERE id=?").run(
      row.branch || basename(row.directory),
      row.id,
    );
  // Explicitly requested reset. Runs once; never deletes terminal sessions or worktrees.
  if (!db.prepare("SELECT 1 FROM desktop_migrations WHERE name=?").get("terminal-desktop-v1")) {
    db.transaction(() => {
      for (const table of [
        "evaluation_baselines",
        "evaluation_attempts",
        "evaluation_runs",
        "repair_attempts",
        "task_events",
        "context_checkpoints",
        "repository_profiles",
        "tool_events",
        "messages",
        "tasks",
        "sessions",
        "schema_version",
      ]) {
        db.exec(`DROP TABLE IF EXISTS ${table}`);
      }
      db.prepare("INSERT INTO desktop_migrations(name, applied_at) VALUES (?, ?)").run(
        "terminal-desktop-v1",
        Date.now(),
      );
    })();
  }
  // Later changes are numbered; everything above is the idempotent baseline for older databases.
  if ((db.pragma("user_version", { simple: true }) as number) < 2) {
    db.transaction(() => {
      db.exec(`ALTER TABLE terminal_sessions ADD COLUMN transport TEXT NOT NULL DEFAULT 'pty';
          ALTER TABLE terminal_sessions ADD COLUMN delegated_from TEXT;
          ALTER TABLE task_workspaces ADD COLUMN chat INTEGER NOT NULL DEFAULT 0;
          CREATE TABLE chat_threads (workspace_id TEXT PRIMARY KEY, agent_id TEXT);
          CREATE TABLE chat_events (
            workspace_id TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL,
            text TEXT NOT NULL, agent_id TEXT, created_at INTEGER NOT NULL,
            PRIMARY KEY (workspace_id, seq)
          );`);
      db.pragma("user_version = 2");
    })();
  }
  if ((db.pragma("user_version", { simple: true }) as number) < 3) {
    db.transaction(() => {
      // What an agent needs to carry on a chat after a restart: its own session id, and the
      // settings (model and so on) the user picked.
      db.exec(`ALTER TABLE chat_threads ADD COLUMN acp_session_id TEXT;
          ALTER TABLE chat_threads ADD COLUMN acp_agent_id TEXT;
          ALTER TABLE chat_threads ADD COLUMN config_json TEXT;`);
      db.pragma("user_version = 3");
    })();
  }
  if ((db.pragma("user_version", { simple: true }) as number) < 4) {
    db.transaction(() => {
      // Slash commands an agent offered last time, so a chat can show them before its agent
      // has started. `directory` is empty for the agent-wide copy.
      db.exec(`CREATE TABLE agent_commands (
            agent_id TEXT NOT NULL, directory TEXT NOT NULL, commands_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL, PRIMARY KEY (agent_id, directory)
          );`);
      db.pragma("user_version = 4");
    })();
  }
  if ((db.pragma("user_version", { simple: true }) as number) < 5) {
    db.transaction(() => {
      // An orchestrator chat hands work to child chats. `request_id` is unique per parent so a
      // request that is retried finds the task it already made.
      db.exec(`ALTER TABLE task_workspaces ADD COLUMN parent_chat_id TEXT;
          CREATE TABLE delegated_tasks (
            id TEXT PRIMARY KEY, parent_chat_id TEXT NOT NULL, child_chat_id TEXT NOT NULL,
            role TEXT, title TEXT NOT NULL, status TEXT NOT NULL, request_id TEXT,
            work_directory TEXT NOT NULL, summary TEXT, created_at INTEGER NOT NULL,
            finished_at INTEGER
          );
          CREATE UNIQUE INDEX delegated_tasks_request
            ON delegated_tasks(parent_chat_id, request_id) WHERE request_id IS NOT NULL;
          CREATE INDEX delegated_tasks_child ON delegated_tasks(child_chat_id);`);
      db.pragma("user_version = 5");
    })();
  }
  if ((db.pragma("user_version", { simple: true }) as number) < 6) {
    db.transaction(() => {
      // The settings (model, mode, ...) an agent offered at its last start, so a chat can show
      // its pickers before the agent process has started.
      db.exec(`CREATE TABLE agent_config (
            agent_id TEXT PRIMARY KEY, config_json TEXT NOT NULL, updated_at INTEGER NOT NULL
          );`);
      db.pragma("user_version = 6");
    })();
  }
  if ((db.pragma("user_version", { simple: true }) as number) < 7) {
    db.transaction(() => {
      // Each tool call an agent makes, merged into one record. The chat keeps one `tool_call`
      // event per call (so history stays ordered) and links to this record by call id.
      db.exec(`ALTER TABLE chat_events ADD COLUMN tool_call_id TEXT;
          CREATE TABLE chat_tool_calls (
            workspace_id TEXT NOT NULL, tool_call_id TEXT NOT NULL, parent_id TEXT, name TEXT,
            kind TEXT, title TEXT, description TEXT, command TEXT, status TEXT NOT NULL,
            output TEXT, background INTEGER NOT NULL DEFAULT 0, output_file TEXT, exit_code INTEGER,
            started_at INTEGER NOT NULL, finished_at INTEGER, ended_at INTEGER,
            PRIMARY KEY (workspace_id, tool_call_id)
          );`);
      db.pragma("user_version = 7");
    })();
  }
  if ((db.pragma("user_version", { simple: true }) as number) < 8) {
    db.transaction(() => {
      // The model and effort a user last picked for each agent; a new chat starts with them.
      db.exec(`CREATE TABLE agent_choices (
            agent_id TEXT NOT NULL, config_id TEXT NOT NULL, value TEXT NOT NULL,
            PRIMARY KEY (agent_id, config_id)
          );`);
      db.pragma("user_version = 8");
    })();
  }
  if ((db.pragma("user_version", { simple: true }) as number) < 9) {
    db.transaction(() => {
      // Each agent keeps its own conversation in a chat, so switching back can resume it.
      // chat_handoffs records what was told to an agent about the others' turns; up_to_seq is
      // how far the journal had been passed on.
      db.exec(`CREATE TABLE chat_agent_sessions (
            workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL, session_id TEXT NOT NULL,
            PRIMARY KEY (workspace_id, agent_id)
          );
          CREATE TABLE chat_handoffs (
            workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL, up_to_seq INTEGER NOT NULL,
            strategy TEXT NOT NULL, items INTEGER NOT NULL, omitted INTEGER NOT NULL,
            delivered_at INTEGER NOT NULL
          );
          CREATE INDEX chat_handoffs_by_agent ON chat_handoffs(workspace_id, agent_id);
          INSERT INTO chat_agent_sessions(workspace_id, agent_id, session_id)
            SELECT workspace_id, acp_agent_id, acp_session_id FROM chat_threads
            WHERE acp_agent_id IS NOT NULL AND acp_session_id IS NOT NULL;`);
      db.pragma("user_version = 9");
    })();
  }
  if ((db.pragma("user_version", { simple: true }) as number) < 10) {
    db.transaction(() => {
      // Which host's daemon owns a workspace; every workspace so far lives on this computer.
      db.exec(`ALTER TABLE task_workspaces ADD COLUMN host_id TEXT NOT NULL DEFAULT 'local'`);
      db.pragma("user_version = 10");
    })();
  }
  if ((db.pragma("user_version", { simple: true }) as number) < 11) {
    db.transaction(() => {
      // The machines this app talks to, and a cache of the workspaces on each (docs/internals/remote-boxes.md).
      // Workspaces name a host through host_id, which is not a foreign key because SQLite
      // cannot add one to an existing table; "local" is always here. A remote daemon runs the
      // same code, so it also gets these tables, unused.
      db.exec(`CREATE TABLE hosts (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL
          );
          CREATE TABLE remote_workspaces (
            host_id TEXT NOT NULL REFERENCES hosts(id), id TEXT NOT NULL, name TEXT NOT NULL,
            branch TEXT, last_active_at INTEGER, PRIMARY KEY (host_id, id)
          );`);
      db.prepare(
        "INSERT INTO hosts(id, name, kind, created_at) VALUES ('local', ?, 'local', ?)",
      ).run("This computer", Date.now());
      db.pragma("user_version = 11");
    })();
  }
  if ((db.pragma("user_version", { simple: true }) as number) < 12) {
    db.transaction(() => {
      // Which agents have written to each chat and how recently, kept up to date on append so
      // the chat overview does not have to group the whole journal on every refresh.
      // IF NOT EXISTS and OR REPLACE keep this safe on a database whose version was rolled back.
      db.exec(`CREATE TABLE IF NOT EXISTS chat_event_agents (
          workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL, last_seq INTEGER NOT NULL,
          PRIMARY KEY (workspace_id, agent_id)
        );
        INSERT OR REPLACE INTO chat_event_agents(workspace_id, agent_id, last_seq)
          SELECT workspace_id, agent_id, MAX(seq) FROM chat_events
          WHERE agent_id IS NOT NULL GROUP BY workspace_id, agent_id;`);
      db.pragma("user_version = 12");
    })();
  }
}

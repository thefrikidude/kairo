import { basename } from "node:path";
import type { ProjectPreferences, WorkspaceOperation } from "../../domain/task-workspace.js";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import type { Host, RemoteWorkspaceSummary } from "../../domain/host.js";
import type { TaskWorkspace } from "../../domain/task-workspace.js";
import type {
  ChatCommand,
  ChatConfigOption,
  ChatEvent,
  ChatThread,
  ChatToolCall,
} from "../../domain/chat.js";
import type { DelegatedTask, TaskStatus } from "../../domain/delegation.js";
import type { NativeAgentSession, TerminalSession } from "../../domain/terminal-agent.js";
import { agentDefinition, normalizeNativeSession } from "../agents/terminal-agent-catalog.js";
import { databasePath, ensureStateDir } from "../filesystem/platform-paths.js";

/** Terminal metadata is durable; PTY handles and vendor conversations are owned elsewhere. */
export class SqliteTerminalSessionStore {
  private constructor(private readonly db: Database.Database) {}
  static async open(path?: string): Promise<SqliteTerminalSessionStore> {
    if (!path) await ensureStateDir();
    const db = new Database(path ?? databasePath());
    try {
      db.pragma("journal_mode=WAL");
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
        if (!columns.has(column))
          db.exec(`ALTER TABLE task_workspaces ADD COLUMN ${column} ${type}`);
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
      db.pragma("foreign_keys=ON");
      return new SqliteTerminalSessionStore(db);
    } catch (error) {
      db.close();
      throw error;
    }
  }
  close(): void {
    this.db.close();
  }
  hosts(): Host[] {
    const rows = this.db.prepare("SELECT * FROM hosts ORDER BY rowid").all() as Record<
      string,
      unknown
    >[];
    return rows.map((row) => ({
      id: String(row.id),
      name: String(row.name),
      kind: String(row.kind),
      createdAt: Number(row.created_at),
    }));
  }
  addHost(input: Pick<Host, "id" | "name" | "kind">): Host {
    const host: Host = { ...input, createdAt: Date.now() };
    this.db
      .prepare("INSERT INTO hosts(id, name, kind, created_at) VALUES (?, ?, ?, ?)")
      .run(host.id, host.name, host.kind, host.createdAt);
    return host;
  }
  /** Swaps one host's cached list for the live one its daemon just reported. */
  replaceRemoteWorkspaces(hostId: string, items: Omit<RemoteWorkspaceSummary, "hostId">[]): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM remote_workspaces WHERE host_id=?").run(hostId);
      const insert = this.db.prepare(
        "INSERT INTO remote_workspaces(host_id, id, name, branch, last_active_at) VALUES (?, ?, ?, ?, ?)",
      );
      for (const item of items) {
        insert.run(hostId, item.id, item.name, item.branch ?? null, item.lastActiveAt ?? null);
      }
    })();
  }
  remoteWorkspaces(hostId: string): RemoteWorkspaceSummary[] {
    const rows = this.db
      .prepare("SELECT * FROM remote_workspaces WHERE host_id=? ORDER BY rowid")
      .all(hostId) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row.id),
      hostId: String(row.host_id),
      name: String(row.name),
      ...(row.branch == null ? {} : { branch: String(row.branch) }),
      ...(row.last_active_at == null ? {} : { lastActiveAt: Number(row.last_active_at) }),
    }));
  }
  registerWorkspace(input: Omit<TaskWorkspace, "id" | "createdAt" | "removedAt">): TaskWorkspace {
    let previous = this.workspaces(true).find((item) => item.directory === input.directory);
    if (previous?.removedAt) {
      if (previous.managed) throw new Error("This workspace was removed. Choose another folder.");
      // Unmanaged folders are only unlisted when their project is deleted, so adding the
      // project again may bring the same folder back.
      this.db.prepare("UPDATE task_workspaces SET removed_at=NULL WHERE id=?").run(previous.id);
      previous = { ...previous, removedAt: undefined, archivedAt: undefined };
    }
    const workspace: TaskWorkspace = {
      ...previous,
      ...input,
      // Every workspace is local until hosts exist; a caller cannot choose one yet.
      hostId: previous?.hostId ?? "local",
      name: previous?.name ?? input.name ?? input.branch ?? basename(input.directory),
      id: previous?.id ?? `ws-${randomUUID()}`,
      createdAt: previous?.createdAt ?? Date.now(),
      managed: previous?.managed || input.managed,
      baseCommit: previous?.baseCommit ?? input.baseCommit,
    };
    this.db
      .prepare(
        `INSERT INTO task_workspaces(id, repository_path, directory, kind, branch, base_commit, managed, host_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(directory) DO UPDATE SET repository_path=excluded.repository_path, kind=excluded.kind, branch=excluded.branch, base_commit=excluded.base_commit, managed=excluded.managed`,
      )
      .run(
        workspace.id,
        workspace.repositoryPath,
        workspace.directory,
        workspace.kind,
        workspace.branch ?? null,
        workspace.baseCommit ?? null,
        workspace.managed ? 1 : 0,
        workspace.hostId,
        workspace.createdAt,
      );
    this.db
      .prepare("UPDATE task_workspaces SET name=?, chat=?, parent_chat_id=? WHERE id=?")
      .run(workspace.name, workspace.chat ? 1 : 0, workspace.parentChatId ?? null, workspace.id);
    return workspace;
  }
  /** Canonicalize legacy aliases without changing physical ownership or native session identity. */
  reconcileWorkspace(
    id: string,
    input: Omit<TaskWorkspace, "id" | "createdAt" | "removedAt">,
  ): TaskWorkspace {
    return this.db.transaction(() => {
      const previous = this.workspace(id);
      if (!previous || previous.removedAt) throw new Error("Workspace not found.");
      const target = this.workspaces().find((item) => item.directory === input.directory);
      if (target && target.id !== id) {
        this.db
          .prepare("UPDATE terminal_sessions SET workspace_id=? WHERE workspace_id=?")
          .run(target.id, id);
        this.db.prepare("DELETE FROM task_workspaces WHERE id=?").run(id);
      } else {
        this.db
          .prepare("UPDATE task_workspaces SET directory=? WHERE id=?")
          .run(input.directory, id);
      }
      return this.registerWorkspace({
        ...input,
        managed: previous.managed || input.managed,
        baseCommit: previous.baseCommit ?? input.baseCommit,
      });
    })();
  }
  workspace(id: string): TaskWorkspace | undefined {
    return this.workspaces(true).find((workspace) => workspace.id === id);
  }
  workspaces(includeRemoved = false): TaskWorkspace[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM task_workspaces ${includeRemoved ? "" : "WHERE removed_at IS NULL"} ORDER BY created_at DESC`,
      )
      .all() as Record<string, unknown>[];
    return rows.map((row) => ({
      name: String(row.name),
      pinned: Boolean(row.pinned),
      archivedAt: row.archived_at == null ? undefined : Number(row.archived_at),
      lastTab: row.last_tab == null ? undefined : String(row.last_tab),
      unavailable: Boolean(row.unavailable),
      chat: Boolean(row.chat),
      parentChatId: row.parent_chat_id == null ? undefined : String(row.parent_chat_id),
      id: String(row.id),
      repositoryPath: String(row.repository_path),
      directory: String(row.directory),
      kind: row.kind as TaskWorkspace["kind"],
      branch: row.branch == null ? undefined : String(row.branch),
      baseCommit: row.base_commit == null ? undefined : String(row.base_commit),
      managed: Boolean(row.managed),
      hostId: String(row.host_id),
      createdAt: Number(row.created_at),
      removedAt: row.removed_at == null ? undefined : Number(row.removed_at),
    }));
  }
  updateWorkspace(
    id: string,
    changes: {
      name?: string;
      pinned?: boolean;
      archivedAt?: number | null;
      lastTab?: string | null;
      unavailable?: boolean;
    },
  ): void {
    if (!this.workspace(id)) throw new Error("Workspace not found.");
    if (changes.name !== undefined) this.title(changes.name);
    const columns = {
      name: "name",
      pinned: "pinned",
      archivedAt: "archived_at",
      lastTab: "last_tab",
      unavailable: "unavailable",
    } as const;
    this.db.transaction(() => {
      for (const key of Object.keys(columns) as (keyof typeof columns)[]) {
        const value = changes[key];
        if (value !== undefined)
          this.db
            .prepare(`UPDATE task_workspaces SET ${columns[key]}=? WHERE id=?`)
            .run(
              typeof value === "boolean"
                ? Number(value)
                : key === "name"
                  ? this.title(value)
                  : value,
              id,
            );
      }
    })();
  }
  /** Chats created before the `chat` flag existed live directly under the chats root. */
  markChats(chatsRoot: string): void {
    this.db
      .prepare("UPDATE task_workspaces SET chat=1 WHERE repository_path=? AND chat=0")
      .run(chatsRoot);
  }
  chatThread(workspaceId: string): ChatThread {
    const agent = this.db
      .prepare("SELECT agent_id FROM chat_threads WHERE workspace_id=?")
      .get(workspaceId) as { agent_id: string | null } | undefined;
    const rows = this.db
      .prepare("SELECT * FROM chat_events WHERE workspace_id=? ORDER BY seq")
      .all(workspaceId) as Record<string, unknown>[];
    const tools = new Map(this.toolCalls(workspaceId).map((call) => [call.id, call]));
    return {
      agentId: agent?.agent_id ?? undefined,
      events: rows.map((row) => {
        const toolCallId = row.tool_call_id == null ? undefined : String(row.tool_call_id);
        return {
          id: String(row.id),
          seq: Number(row.seq),
          kind: row.kind as ChatEvent["kind"],
          text: String(row.text),
          agentId: row.agent_id == null ? undefined : String(row.agent_id),
          createdAt: Number(row.created_at),
          ...(toolCallId ? { toolCallId, tool: tools.get(toolCallId) } : {}),
        };
      }),
    };
  }
  /** The tool calls of one chat, merged from the updates the agent sent for each. */
  toolCalls(workspaceId: string): ChatToolCall[] {
    const rows = this.db
      .prepare("SELECT * FROM chat_tool_calls WHERE workspace_id=?")
      .all(workspaceId) as Record<string, unknown>[];
    const text = (value: unknown) => (value == null ? undefined : String(value));
    const number = (value: unknown) => (value == null ? undefined : Number(value));
    return rows.map((row) => ({
      id: String(row.tool_call_id),
      parentId: text(row.parent_id),
      name: text(row.name),
      kind: text(row.kind),
      title: text(row.title),
      description: text(row.description),
      command: text(row.command),
      status: row.status as ChatToolCall["status"],
      output: text(row.output),
      background: Boolean(row.background) || undefined,
      outputFile: text(row.output_file),
      exitCode: number(row.exit_code),
      startedAt: Number(row.started_at),
      finishedAt: number(row.finished_at),
      endedAt: number(row.ended_at),
    }));
  }
  saveToolCall(workspaceId: string, call: ChatToolCall): void {
    this.db
      .prepare(
        `INSERT INTO chat_tool_calls(workspace_id, tool_call_id, parent_id, name, kind, title, description,
           command, status, output, background, output_file, exit_code, started_at, finished_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, tool_call_id) DO UPDATE SET parent_id=excluded.parent_id,
           name=excluded.name, kind=excluded.kind, title=excluded.title, description=excluded.description,
           command=excluded.command, status=excluded.status, output=excluded.output,
           background=excluded.background, output_file=excluded.output_file, exit_code=excluded.exit_code,
           finished_at=excluded.finished_at, ended_at=excluded.ended_at`,
      )
      .run(
        workspaceId,
        call.id,
        call.parentId ?? null,
        call.name ?? null,
        call.kind ?? null,
        call.title ?? null,
        call.description ?? null,
        call.command ?? null,
        call.status,
        call.output ?? null,
        call.background ? 1 : 0,
        call.outputFile ?? null,
        call.exitCode ?? null,
        call.startedAt,
        call.finishedAt ?? null,
        call.endedAt ?? null,
      );
  }
  /** After a restart nothing is running: calls still marked so were cut off. */
  interruptToolCalls(): void {
    this.db
      .prepare(
        "UPDATE chat_tool_calls SET status='interrupted', finished_at=COALESCE(finished_at, ?) WHERE status='running'",
      )
      .run(Date.now());
    // A background command may well have kept running, but Kairo can no longer follow it.
    this.db
      .prepare(
        "UPDATE chat_tool_calls SET ended_at=? WHERE background=1 AND ended_at IS NULL AND status IN ('completed','interrupted')",
      )
      .run(Date.now());
  }
  /**
   * Every chat that has a conversation, with its last message and agents used, for the status
   * list. `agentIds` is ordered by each agent's latest event, least recent first, with the
   * chat's selected agent moved to the end.
   */
  chatSummaries(): {
    workspaceId: string;
    agentId?: string;
    agentIds: string[];
    lastKind?: ChatEvent["kind"];
    lastText?: string;
    lastAt?: number;
  }[] {
    const historyRows = this.db
      .prepare(
        "SELECT workspace_id, agent_id FROM chat_event_agents ORDER BY workspace_id, last_seq",
      )
      .all() as { workspace_id: string; agent_id: string }[];
    const agentsByWorkspace = new Map<string, string[]>();
    for (const item of historyRows) {
      const list = agentsByWorkspace.get(item.workspace_id) ?? [];
      list.push(item.agent_id);
      agentsByWorkspace.set(item.workspace_id, list);
    }
    const rows = this.db
      .prepare(
        // CROSS JOIN keeps chat_threads as the outer loop; left to itself the planner scans the
        // whole journal instead of looking up each thread's last event.
        `SELECT t.workspace_id, t.agent_id, e.kind, e.text, e.created_at
           FROM chat_threads t
           CROSS JOIN chat_events e ON e.workspace_id = t.workspace_id
            AND e.seq = (SELECT MAX(seq) FROM chat_events WHERE workspace_id = t.workspace_id)`,
      )
      .all() as Record<string, unknown>[];
    return rows.map((row) => {
      const workspaceId = String(row.workspace_id);
      const agentId = row.agent_id == null ? undefined : String(row.agent_id);
      const used = [...(agentsByWorkspace.get(workspaceId) ?? [])];
      if (agentId) {
        const index = used.indexOf(agentId);
        if (index >= 0) used.splice(index, 1);
        used.push(agentId);
      }
      return {
        workspaceId,
        agentId,
        agentIds: used,
        lastKind: row.kind as ChatEvent["kind"],
        lastText: String(row.text),
        lastAt: Number(row.created_at),
      };
    });
  }
  /** The settings an agent offered at its last start, if it has started before. */
  agentConfig(agentId: string): ChatConfigOption[] | undefined {
    const row = this.db
      .prepare("SELECT config_json FROM agent_config WHERE agent_id=?")
      .get(agentId) as { config_json: string } | undefined;
    if (!row) return undefined;
    try {
      return JSON.parse(row.config_json) as ChatConfigOption[];
    } catch {
      return undefined;
    }
  }
  saveAgentConfig(agentId: string, options: ChatConfigOption[]): void {
    this.db
      .prepare(
        "INSERT INTO agent_config(agent_id, config_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(agent_id) DO UPDATE SET config_json=excluded.config_json, updated_at=excluded.updated_at",
      )
      .run(agentId, JSON.stringify(options), Date.now());
  }
  /** When this agent's settings were last read from it, so they are only looked up again when old. */
  agentConfigAge(agentId: string): number | undefined {
    const row = this.db
      .prepare("SELECT updated_at FROM agent_config WHERE agent_id=?")
      .get(agentId) as { updated_at: number } | undefined;
    return row ? Date.now() - row.updated_at : undefined;
  }
  agentChoices(agentId: string): Record<string, string> {
    const rows = this.db
      .prepare("SELECT config_id, value FROM agent_choices WHERE agent_id=?")
      .all(agentId) as { config_id: string; value: string }[];
    return Object.fromEntries(rows.map((row) => [row.config_id, row.value]));
  }
  saveAgentChoice(agentId: string, configId: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO agent_choices(agent_id, config_id, value) VALUES (?, ?, ?) ON CONFLICT(agent_id, config_id) DO UPDATE SET value=excluded.value",
      )
      .run(agentId, configId, value);
  }
  /** Commands an agent offered before: those for this folder, else any it offered anywhere. */
  agentCommands(agentId: string, directory: string): ChatCommand[] | undefined {
    const row = this.db
      .prepare(
        "SELECT commands_json FROM agent_commands WHERE agent_id=? AND directory IN (?, '') ORDER BY length(directory) DESC LIMIT 1",
      )
      .get(agentId, directory) as { commands_json: string } | undefined;
    if (!row) return undefined;
    try {
      const value: unknown = JSON.parse(row.commands_json);
      return Array.isArray(value) ? (value as ChatCommand[]) : undefined;
    } catch {
      return undefined;
    }
  }
  saveAgentCommands(agentId: string, directory: string, commands: ChatCommand[]): void {
    const json = JSON.stringify(commands);
    const save = this.db.prepare(
      `INSERT INTO agent_commands(agent_id, directory, commands_json, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(agent_id, directory) DO UPDATE SET commands_json=excluded.commands_json, updated_at=excluded.updated_at`,
    );
    this.db.transaction(() => {
      save.run(agentId, directory, json, Date.now());
      save.run(agentId, "", json, Date.now());
    })();
  }
  /** The agent's own session for a chat and the settings the user chose, for resuming it later. */
  chatAgentState(workspaceId: string): {
    agentId?: string;
    sessionId?: string;
    config: Record<string, string>;
  } {
    const row = this.db
      .prepare(
        "SELECT acp_agent_id, acp_session_id, config_json FROM chat_threads WHERE workspace_id=?",
      )
      .get(workspaceId) as
      | { acp_agent_id: string | null; acp_session_id: string | null; config_json: string | null }
      | undefined;
    let config: Record<string, string> = {};
    try {
      const value: unknown = JSON.parse(row?.config_json ?? "{}");
      if (value && typeof value === "object")
        config = Object.fromEntries(
          Object.entries(value).filter(([, item]) => typeof item === "string"),
        ) as Record<string, string>;
    } catch {
      /* unreadable settings are treated as none */
    }
    return {
      agentId: row?.acp_agent_id ?? undefined,
      sessionId: row?.acp_session_id ?? undefined,
      config,
    };
  }
  /** The conversation this agent has had in this chat, if any. */
  chatAgentSession(workspaceId: string, agentId: string): string | undefined {
    const row = this.db
      .prepare("SELECT session_id FROM chat_agent_sessions WHERE workspace_id=? AND agent_id=?")
      .get(workspaceId, agentId) as { session_id: string } | undefined;
    return row?.session_id;
  }
  /** How far into the journal this agent has been told about, and when. */
  chatHandoffMark(workspaceId: string, agentId: string): number {
    const row = this.db
      .prepare(
        "SELECT MAX(up_to_seq) AS seq FROM chat_handoffs WHERE workspace_id=? AND agent_id=?",
      )
      .get(workspaceId, agentId) as { seq: number | null };
    return row.seq ?? 0;
  }
  saveChatHandoff(
    workspaceId: string,
    record: { agentId: string; upToSeq: number; strategy: string; items: number; omitted: number },
  ): void {
    if (!this.workspace(workspaceId)) return;
    this.db
      .prepare(
        "INSERT INTO chat_handoffs(workspace_id, agent_id, up_to_seq, strategy, items, omitted, delivered_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        workspaceId,
        record.agentId,
        record.upToSeq,
        record.strategy,
        record.items,
        record.omitted,
        Date.now(),
      );
  }
  saveChatAgentSession(workspaceId: string, agentId: string, sessionId: string | undefined): void {
    if (!this.workspace(workspaceId)) return;
    if (sessionId)
      this.db
        .prepare(
          `INSERT INTO chat_agent_sessions(workspace_id, agent_id, session_id) VALUES (?, ?, ?)
           ON CONFLICT(workspace_id, agent_id) DO UPDATE SET session_id=excluded.session_id`,
        )
        .run(workspaceId, agentId, sessionId);
    else
      this.db
        .prepare("DELETE FROM chat_agent_sessions WHERE workspace_id=? AND agent_id=?")
        .run(workspaceId, agentId);
    this.db
      .prepare(
        `INSERT INTO chat_threads(workspace_id, acp_agent_id, acp_session_id) VALUES (?, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET acp_agent_id=excluded.acp_agent_id, acp_session_id=excluded.acp_session_id`,
      )
      .run(workspaceId, agentId, sessionId ?? null);
  }
  saveChatConfig(workspaceId: string, config: Record<string, string>): void {
    if (!this.workspace(workspaceId)) return;
    this.db
      .prepare(
        `INSERT INTO chat_threads(workspace_id, config_json) VALUES (?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET config_json=excluded.config_json`,
      )
      .run(workspaceId, JSON.stringify(config));
  }
  /** Adds events at the end of a chat and optionally records which agent is selected. */
  appendChat(
    workspaceId: string,
    events: Omit<ChatEvent, "id" | "createdAt">[],
    agentId?: string,
  ): ChatThread {
    if (!this.workspace(workspaceId)) throw new Error("Workspace not found.");
    this.db.transaction(() => {
      if (agentId !== undefined)
        this.db
          .prepare(
            "INSERT INTO chat_threads(workspace_id, agent_id) VALUES (?, ?) ON CONFLICT(workspace_id) DO UPDATE SET agent_id=excluded.agent_id",
          )
          .run(workspaceId, agentId);
      let seq =
        (
          this.db
            .prepare("SELECT MAX(seq) AS seq FROM chat_events WHERE workspace_id=?")
            .get(workspaceId) as { seq: number | null }
        ).seq ?? 0;
      for (const event of events) {
        this.db
          .prepare(
            "INSERT INTO chat_events(workspace_id, seq, id, kind, text, agent_id, created_at, tool_call_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            workspaceId,
            ++seq,
            randomUUID(),
            event.kind,
            event.text,
            event.agentId ?? null,
            Date.now(),
            event.toolCallId ?? null,
          );
        if (event.agentId)
          this.db
            .prepare(
              `INSERT INTO chat_event_agents(workspace_id, agent_id, last_seq) VALUES (?, ?, ?)
                ON CONFLICT(workspace_id, agent_id) DO UPDATE SET last_seq=excluded.last_seq`,
            )
            .run(workspaceId, event.agentId, seq);
      }
    })();
    return this.chatThread(workspaceId);
  }
  /** Brings in a thread saved by an older version in the renderer; a chat that has history is kept. */
  importChat(workspaceId: string, thread: ChatThread): void {
    if (!this.workspace(workspaceId) || this.chatThread(workspaceId).events.length) return;
    this.appendChat(
      workspaceId,
      thread.events.map(({ kind, text, agentId }) => ({ kind, text, agentId })),
      thread.agentId,
    );
  }
  deleteChat(workspaceId: string): void {
    this.db.prepare("DELETE FROM chat_events WHERE workspace_id=?").run(workspaceId);
    this.db.prepare("DELETE FROM chat_event_agents WHERE workspace_id=?").run(workspaceId);
    this.db.prepare("DELETE FROM chat_threads WHERE workspace_id=?").run(workspaceId);
    this.db.prepare("DELETE FROM chat_tool_calls WHERE workspace_id=?").run(workspaceId);
    this.db.prepare("DELETE FROM chat_agent_sessions WHERE workspace_id=?").run(workspaceId);
    this.db.prepare("DELETE FROM chat_handoffs WHERE workspace_id=?").run(workspaceId);
    this.db
      .prepare("DELETE FROM delegated_tasks WHERE parent_chat_id=? OR child_chat_id=?")
      .run(workspaceId, workspaceId);
    // Children of a deleted orchestrator stay as ordinary chats.
    this.db
      .prepare("UPDATE task_workspaces SET parent_chat_id=NULL WHERE parent_chat_id=?")
      .run(workspaceId);
  }
  createTask(task: Omit<DelegatedTask, "createdAt">): DelegatedTask {
    const created = { ...task, createdAt: Date.now() };
    this.db
      .prepare(
        `INSERT INTO delegated_tasks(id, parent_chat_id, child_chat_id, role, title, status, request_id,
          work_directory, summary, created_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        created.id,
        created.parentChatId,
        created.childChatId,
        created.role ?? null,
        created.title,
        created.status,
        created.requestId ?? null,
        created.workDirectory,
        created.summary ?? null,
        created.createdAt,
        created.finishedAt ?? null,
      );
    return created;
  }
  task(id: string): DelegatedTask | undefined {
    return this.tasks("id=?", id)[0];
  }
  /** The task a retried request already made, if any. */
  taskByRequest(parentChatId: string, requestId: string): DelegatedTask | undefined {
    return this.tasks("parent_chat_id=? AND request_id=?", parentChatId, requestId)[0];
  }
  taskByChild(childChatId: string): DelegatedTask | undefined {
    return this.tasks("child_chat_id=?", childChatId)[0];
  }
  tasksOf(parentChatId: string): DelegatedTask[] {
    return this.tasks("parent_chat_id=?", parentChatId);
  }
  updateTask(
    id: string,
    changes: { status?: TaskStatus; summary?: string; finishedAt?: number | null },
  ): void {
    const clearFinished = changes.finishedAt === null;
    this.db
      .prepare(
        `UPDATE delegated_tasks
         SET status=COALESCE(?, status),
             summary=COALESCE(?, summary),
             finished_at=CASE WHEN ? THEN NULL ELSE COALESCE(?, finished_at) END
         WHERE id=?`,
      )
      .run(
        changes.status ?? null,
        changes.summary ?? null,
        clearFinished ? 1 : 0,
        clearFinished ? null : (changes.finishedAt ?? null),
        id,
      );
  }
  /** After a restart no agent is running, so nothing unfinished can still be going. */
  interruptTasks(): void {
    this.db
      .prepare(
        "UPDATE delegated_tasks SET status='interrupted', finished_at=? WHERE status IN ('queued','running','waiting')",
      )
      .run(Date.now());
  }
  private tasks(where: string, ...args: string[]): DelegatedTask[] {
    const rows = this.db
      .prepare(`SELECT * FROM delegated_tasks WHERE ${where} ORDER BY created_at, rowid`)
      .all(...args) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row.id),
      parentChatId: String(row.parent_chat_id),
      childChatId: String(row.child_chat_id),
      role: row.role == null ? undefined : String(row.role),
      title: String(row.title),
      status: row.status as TaskStatus,
      requestId: row.request_id == null ? undefined : String(row.request_id),
      workDirectory: String(row.work_directory),
      summary: row.summary == null ? undefined : String(row.summary),
      createdAt: Number(row.created_at),
      finishedAt: row.finished_at == null ? undefined : Number(row.finished_at),
    }));
  }
  preferences(repositoryPath: string): ProjectPreferences {
    const row = this.db
      .prepare("SELECT preferences_json FROM workspace_projects WHERE repository_path=?")
      .get(repositoryPath) as { preferences_json: string } | undefined;
    return row
      ? JSON.parse(row.preferences_json)
      : { repositoryPath, setupScript: "", copyPaths: [] };
  }
  /** Projects the user added, shown even before they have a workspace. */
  projects(): string[] {
    return (
      this.db
        .prepare("SELECT repository_path FROM registered_projects ORDER BY added_at")
        .all() as { repository_path: string }[]
    ).map((row) => row.repository_path);
  }
  registerProject(repositoryPath: string): void {
    this.db
      .prepare("INSERT OR IGNORE INTO registered_projects VALUES (?, ?)")
      .run(repositoryPath, Date.now());
  }
  removeProject(repositoryPath: string): void {
    this.db.prepare("DELETE FROM registered_projects WHERE repository_path=?").run(repositoryPath);
  }
  savePreferences(value: ProjectPreferences): void {
    this.db
      .prepare(
        "INSERT INTO workspace_projects VALUES (?, ?) ON CONFLICT(repository_path) DO UPDATE SET preferences_json=excluded.preferences_json",
      )
      .run(value.repositoryPath, JSON.stringify(value));
  }
  operations(): WorkspaceOperation[] {
    return (
      this.db
        .prepare("SELECT operation_json FROM workspace_operations ORDER BY rowid DESC")
        .all() as { operation_json: string }[]
    ).map((row) => JSON.parse(row.operation_json));
  }
  saveOperation(value: WorkspaceOperation): void {
    this.db
      .prepare(
        "INSERT INTO workspace_operations VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET operation_json=excluded.operation_json",
      )
      .run(value.id, JSON.stringify(value));
  }
  markWorkspaceRemoved(id: string): void {
    const result = this.db
      .prepare("UPDATE task_workspaces SET removed_at=? WHERE id=? AND removed_at IS NULL")
      .run(Date.now(), id);
    if (result.changes !== 1) throw new Error("Workspace not found.");
  }

  create(workspaceId: string, agentId: string, title?: string): TerminalSession {
    const workspace = this.workspace(workspaceId);
    if (!workspace || workspace.removedAt) throw new Error("Workspace is unavailable.");
    const agent = agentDefinition(agentId);
    const session: TerminalSession = {
      id: randomUUID(),
      workspaceId,
      agentId,
      title: this.title(title ?? agent.name),
      transport: "pty",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.db
      .prepare(
        "INSERT INTO terminal_sessions(id, workspace_id, agent_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(session.id, workspaceId, agentId, session.title, session.createdAt, session.updatedAt);
    return session;
  }
  private title(value: unknown): string {
    if (typeof value !== "string" || !value.trim() || value.length > 200)
      throw new Error("Enter a session name between 1 and 200 characters.");
    return value.trim().replace(/\s+/g, " ");
  }
  private row(row: Record<string, unknown>): TerminalSession {
    return {
      id: String(row.id),
      workspaceId: String(row.workspace_id),
      agentId: String(row.agent_id),
      title: String(row.title),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      transport: row.transport === "acp" ? "acp" : "pty",
      delegatedFrom: row.delegated_from == null ? undefined : String(row.delegated_from),
      lastStartedAt: row.last_started_at == null ? undefined : Number(row.last_started_at),
      archivedAt: row.archived_at == null ? undefined : Number(row.archived_at),
      nativeSession:
        row.native_session_json == null
          ? undefined
          : normalizeNativeSession(JSON.parse(String(row.native_session_json))),
    };
  }
  get(id: string): TerminalSession | undefined {
    const row = this.db.prepare("SELECT * FROM terminal_sessions WHERE id=?").get(id) as
      Record<string, unknown> | undefined;
    return row ? this.row(row) : undefined;
  }
  list(archived = false): TerminalSession[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM terminal_sessions WHERE archived_at IS ${archived ? "NOT " : ""}NULL ORDER BY updated_at DESC`,
        )
        .all() as Record<string, unknown>[]
    ).map((row) => this.row(row));
  }
  rename(id: string, title: unknown): void {
    this.update(id, "title", this.title(title));
  }
  archive(id: string): void {
    this.update(id, "archived_at", Date.now());
  }
  restore(id: string): void {
    const session = this.get(id);
    if (!session || this.workspace(session.workspaceId)?.removedAt)
      throw new Error("This session's workspace is unavailable.");
    this.update(id, "archived_at", null);
  }
  markStarted(id: string, at: number): void {
    if (
      this.db.prepare("UPDATE terminal_sessions SET last_started_at=? WHERE id=?").run(at, id)
        .changes !== 1
    )
      throw new Error("Session not found.");
  }
  clearNativeSession(id: string): void {
    this.update(id, "native_session_json", null);
  }
  setNativeSession(id: string, value: NativeAgentSession): void {
    this.update(id, "native_session_json", JSON.stringify(normalizeNativeSession(value)));
  }
  private update(
    id: string,
    column: "title" | "archived_at" | "native_session_json",
    value: string | number | null,
  ): void {
    const result = this.db
      .prepare(`UPDATE terminal_sessions SET ${column}=?, updated_at=? WHERE id=?`)
      .run(value, Date.now(), id);
    if (result.changes !== 1) throw new Error("Session not found.");
  }
  delete(id: string): void {
    const result = this.db.prepare("DELETE FROM terminal_sessions WHERE id=?").run(id);
    if (result.changes !== 1) throw new Error("Session not found.");
    if (this.activeSessionId() === id) this.setActiveSession(undefined);
  }
  activeWorkspaceId(): string | undefined {
    const row = this.db
      .prepare("SELECT value FROM desktop_state WHERE key='active_workspace'")
      .get() as { value: string } | undefined;
    return row?.value;
  }
  setActiveWorkspace(id: string | undefined): void {
    if (!id) {
      this.db.prepare("DELETE FROM desktop_state WHERE key='active_workspace'").run();
      return;
    }
    const workspace = this.workspace(id);
    if (!workspace || workspace.removedAt) throw new Error("Choose an available workspace.");
    this.db
      .prepare(
        "INSERT INTO desktop_state(key,value) VALUES ('active_workspace', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(id);
  }
  activeSessionId(): string | undefined {
    const row = this.db
      .prepare("SELECT value FROM desktop_state WHERE key='active_session'")
      .get() as { value: string } | undefined;
    return row?.value;
  }
  /** Whether the user turned agent orchestration on or off in Settings; undefined if never set. */
  orchestratorEnabled(): boolean | undefined {
    const row = this.db
      .prepare("SELECT value FROM desktop_state WHERE key='orchestrator_enabled'")
      .get() as { value: string } | undefined;
    if (!row) return undefined;
    return row.value === "1";
  }
  setOrchestratorEnabled(enabled: boolean): void {
    this.db
      .prepare(
        "INSERT INTO desktop_state(key,value) VALUES ('orchestrator_enabled', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(enabled ? "1" : "0");
  }
  setActiveSession(id: string | undefined): void {
    if (!id) {
      this.db.prepare("DELETE FROM desktop_state WHERE key='active_session'").run();
      return;
    }
    const session = this.get(id);
    if (!session || session.archivedAt) throw new Error("Choose an active session.");
    this.setActiveWorkspace(session.workspaceId);
    this.updateWorkspace(session.workspaceId, { lastTab: `session:${id}` });
    this.db
      .prepare(
        "INSERT INTO desktop_state(key,value) VALUES ('active_session', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(id);
  }
}

import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type {
  ChatPlacement,
  FolderDescription,
  ProjectPreferences,
  TaskWorkspace,
  WorkspaceOperation,
} from "../../domain/task-workspace.js";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import type { Host, RemoteWorkspaceSummary } from "../../domain/host.js";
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
import { migrateToVersion12 } from "./workspace-migrations.js";

/** The schema version this code writes; see the numbered migrations in `open`. */
export const SCHEMA_VERSION = 13;

const userVersion = (db: Database.Database) =>
  db.pragma("user_version", { simple: true }) as number;

/**
 * Copies an existing database before a migration changes it, so a bad migration can be undone by
 * hand. `VACUUM INTO` writes one consistent file that includes what is still in the WAL.
 */
function backUpBeforeMigrating(db: Database.Database, file: string): string | undefined {
  if (file === ":memory:" || file === "") return undefined;
  const version = userVersion(db);
  if (version >= SCHEMA_VERSION) return undefined;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").get()) return undefined;
  const target = `${file}.backup-v${version}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  db.prepare("VACUUM INTO ?").run(target);
  return target;
}

/** Chats with no project live in folders under `chats` next to the database. */
function chatsRootFor(file: string): string[] {
  const root = join(dirname(file), "chats");
  try {
    return [root, realpathSync(root)];
  } catch {
    return [root, root];
  }
}

/** Terminal metadata is durable; PTY handles and vendor conversations are owned elsewhere. */
export class SqliteTerminalSessionStore {
  private constructor(private readonly db: Database.Database) {}
  static async open(path?: string): Promise<SqliteTerminalSessionStore> {
    if (!path) await ensureStateDir();
    const file = path ?? databasePath();
    const db = new Database(file);
    try {
      db.pragma("journal_mode=WAL");
      backUpBeforeMigrating(db, file);
      // Everything up to version 12 describes the older workspace tables, which version 13
      // replaces; a database already past it skips all of it.
      if (userVersion(db) < SCHEMA_VERSION) migrateToVersion12(db);
      if (userVersion(db) < SCHEMA_VERSION)
        SqliteTerminalSessionStore.migrateToChats(db, chatsRootFor(file));
      db.pragma("foreign_keys=ON");
      return new SqliteTerminalSessionStore(db);
    } catch (error) {
      db.close();
      throw error;
    }
  }
  /**
   * Version 13: projects hold chats, and every workspace becomes one chat. A chat's folder is no
   * longer unique, so several chats can share a project folder. Ids are kept, so chat history,
   * terminal sessions and saved agent sessions stay attached (docs/internals/projects-and-chats.md).
   */
  private static migrateToChats(db: Database.Database, chatsRoot: string[]): void {
    db.transaction(() => {
      db.exec(`CREATE TABLE chats (
          id TEXT PRIMARY KEY, host_id TEXT NOT NULL DEFAULT 'local', project_path TEXT,
          directory TEXT NOT NULL, kind TEXT NOT NULL, branch TEXT, base_commit TEXT,
          managed INTEGER NOT NULL DEFAULT 0, name TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
          archived_at INTEGER, last_tab TEXT, unavailable INTEGER NOT NULL DEFAULT 0,
          parent_chat_id TEXT, created_at INTEGER NOT NULL, removed_at INTEGER
        );
        CREATE INDEX chats_directory ON chats(directory);
        CREATE INDEX chats_project ON chats(project_path);`);
      // A workspace flagged as a chat, or one made before the flag existed (it lives under the
      // chats folder), has no project; any other workspace belongs to its repository's project.
      db.prepare(
        `INSERT INTO chats(id, host_id, project_path, directory, kind, branch, base_commit, managed,
           name, pinned, archived_at, last_tab, unavailable, parent_chat_id, created_at, removed_at)
         SELECT id, host_id,
           CASE WHEN chat=1 OR repository_path IN (?, ?) THEN NULL ELSE repository_path END,
           directory, kind, branch, base_commit, managed, COALESCE(name, directory),
           COALESCE(pinned, 0), archived_at, last_tab, COALESCE(unavailable, 0), parent_chat_id,
           created_at, removed_at
         FROM task_workspaces`,
      ).run(chatsRoot[0], chatsRoot[1]);
      // A task that shared its parent's folder had a private folder of its own; it now belongs to
      // its parent's project, so it is listed with it.
      db.exec(`UPDATE chats SET project_path =
          (SELECT parent.project_path FROM chats parent WHERE parent.id = chats.parent_chat_id)
        WHERE parent_chat_id IS NOT NULL AND project_path IS NULL;
        CREATE TABLE terminal_sessions_v13 (
          id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id), agent_id TEXT NOT NULL,
          title TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          archived_at INTEGER, native_session_json TEXT, last_started_at INTEGER,
          transport TEXT NOT NULL DEFAULT 'pty', delegated_from TEXT
        );
        INSERT INTO terminal_sessions_v13(id, chat_id, agent_id, title, created_at, updated_at,
            archived_at, native_session_json, last_started_at, transport, delegated_from)
          SELECT id, workspace_id, agent_id, title, created_at, updated_at, archived_at,
            native_session_json, last_started_at, transport, delegated_from
          FROM terminal_sessions;
        DROP TABLE terminal_sessions;
        DROP TABLE task_workspaces;
        ALTER TABLE terminal_sessions_v13 RENAME TO terminal_sessions;
        CREATE INDEX terminal_sessions_chat ON terminal_sessions(chat_id);
        ALTER TABLE chat_threads RENAME COLUMN workspace_id TO chat_id;
        ALTER TABLE chat_events RENAME COLUMN workspace_id TO chat_id;
        ALTER TABLE chat_tool_calls RENAME COLUMN workspace_id TO chat_id;
        ALTER TABLE chat_agent_sessions RENAME COLUMN workspace_id TO chat_id;
        ALTER TABLE chat_handoffs RENAME COLUMN workspace_id TO chat_id;
        ALTER TABLE chat_event_agents RENAME COLUMN workspace_id TO chat_id;
        ALTER TABLE remote_workspaces RENAME TO remote_chats;
        ALTER TABLE registered_projects RENAME TO projects;
        ALTER TABLE projects RENAME COLUMN repository_path TO path;
        ALTER TABLE projects ADD COLUMN host_id TEXT NOT NULL DEFAULT 'local';
        INSERT OR IGNORE INTO projects(path, added_at)
          SELECT project_path, MIN(created_at) FROM chats
          WHERE project_path IS NOT NULL AND removed_at IS NULL GROUP BY project_path;
        ALTER TABLE workspace_projects RENAME TO project_settings;
        ALTER TABLE project_settings RENAME COLUMN repository_path TO project_path;
        ALTER TABLE workspace_operations RENAME TO worktree_preparations;
        UPDATE desktop_state SET key='active_chat' WHERE key='active_workspace';`);
      db.pragma("user_version = 13");
    })();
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
      this.db.prepare("DELETE FROM remote_chats WHERE host_id=?").run(hostId);
      const insert = this.db.prepare(
        "INSERT INTO remote_chats(host_id, id, name, branch, last_active_at) VALUES (?, ?, ?, ?, ?)",
      );
      for (const item of items) {
        insert.run(hostId, item.id, item.name, item.branch ?? null, item.lastActiveAt ?? null);
      }
    })();
  }
  remoteWorkspaces(hostId: string): RemoteWorkspaceSummary[] {
    const rows = this.db
      .prepare("SELECT * FROM remote_chats WHERE host_id=? ORDER BY rowid")
      .all(hostId) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row.id),
      hostId: String(row.host_id),
      name: String(row.name),
      ...(row.branch == null ? {} : { branch: String(row.branch) }),
      ...(row.last_active_at == null ? {} : { lastActiveAt: Number(row.last_active_at) }),
    }));
  }
  /** Adds a new chat. Its folder may already hold other chats; each chat is its own row. */
  addChat(input: ChatPlacement): TaskWorkspace {
    const chat: TaskWorkspace = {
      id: `chat-${randomUUID()}`,
      projectPath: input.projectPath,
      directory: input.directory,
      kind: input.kind,
      branch: input.branch,
      baseCommit: input.baseCommit,
      managed: input.managed,
      // Every chat is local until hosts exist; a caller cannot choose one yet.
      hostId: "local",
      name: input.name?.trim() || input.branch || basename(input.directory),
      parentChatId: input.parentChatId,
      createdAt: Date.now(),
    };
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO chats(id, host_id, project_path, directory, kind, branch, base_commit, managed,
             name, parent_chat_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          chat.id,
          chat.hostId,
          chat.projectPath ?? null,
          chat.directory,
          chat.kind,
          chat.branch ?? null,
          chat.baseCommit ?? null,
          chat.managed ? 1 : 0,
          chat.name,
          chat.parentChatId ?? null,
          chat.createdAt,
        );
      // A chat's project is always one the user can see, even if it was never added by hand.
      if (chat.projectPath) this.registerProject(chat.projectPath);
    })();
    return chat;
  }
  /**
   * Records what Git now says about a chat's folder (its branch can change under it). The chat's
   * project and the commit its review starts from stay as they were.
   */
  refreshChat(id: string, description: FolderDescription): TaskWorkspace {
    const previous = this.workspace(id);
    if (!previous || previous.removedAt) throw new Error("Chat not found.");
    this.db
      .prepare(
        "UPDATE chats SET directory=?, kind=?, branch=?, base_commit=COALESCE(base_commit, ?) WHERE id=?",
      )
      .run(
        description.directory,
        description.kind,
        description.branch ?? null,
        description.baseCommit ?? null,
        id,
      );
    return this.workspace(id)!;
  }
  /** The chat a Kairo-made worktree was registered for, if it was. */
  managedChat(directory: string): TaskWorkspace | undefined {
    const row = this.db
      .prepare(
        "SELECT * FROM chats WHERE directory=? AND managed=1 AND removed_at IS NULL ORDER BY created_at LIMIT 1",
      )
      .get(directory) as Record<string, unknown> | undefined;
    return row ? this.chatRow(row) : undefined;
  }
  workspace(id: string): TaskWorkspace | undefined {
    const row = this.db.prepare("SELECT * FROM chats WHERE id=?").get(id) as
      Record<string, unknown> | undefined;
    return row ? this.chatRow(row) : undefined;
  }
  workspaces(includeRemoved = false): TaskWorkspace[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM chats ${includeRemoved ? "" : "WHERE removed_at IS NULL"} ORDER BY created_at DESC, rowid DESC`,
      )
      .all() as Record<string, unknown>[];
    return rows.map((row) => this.chatRow(row));
  }
  private chatRow(row: Record<string, unknown>): TaskWorkspace {
    return {
      id: String(row.id),
      projectPath: row.project_path == null ? undefined : String(row.project_path),
      directory: String(row.directory),
      kind: row.kind as TaskWorkspace["kind"],
      branch: row.branch == null ? undefined : String(row.branch),
      baseCommit: row.base_commit == null ? undefined : String(row.base_commit),
      managed: Boolean(row.managed),
      hostId: String(row.host_id),
      name: String(row.name),
      pinned: Boolean(row.pinned),
      archivedAt: row.archived_at == null ? undefined : Number(row.archived_at),
      lastTab: row.last_tab == null ? undefined : String(row.last_tab),
      unavailable: Boolean(row.unavailable),
      parentChatId: row.parent_chat_id == null ? undefined : String(row.parent_chat_id),
      createdAt: Number(row.created_at),
      removedAt: row.removed_at == null ? undefined : Number(row.removed_at),
    };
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
    if (!this.workspace(id)) throw new Error("Chat not found.");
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
            .prepare(`UPDATE chats SET ${columns[key]}=? WHERE id=?`)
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
  chatThread(workspaceId: string): ChatThread {
    const agent = this.db
      .prepare("SELECT agent_id FROM chat_threads WHERE chat_id=?")
      .get(workspaceId) as { agent_id: string | null } | undefined;
    const rows = this.db
      .prepare("SELECT * FROM chat_events WHERE chat_id=? ORDER BY seq")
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
      .prepare("SELECT * FROM chat_tool_calls WHERE chat_id=?")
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
        `INSERT INTO chat_tool_calls(chat_id, tool_call_id, parent_id, name, kind, title, description,
           command, status, output, background, output_file, exit_code, started_at, finished_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_id, tool_call_id) DO UPDATE SET parent_id=excluded.parent_id,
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
      .prepare("SELECT chat_id, agent_id FROM chat_event_agents ORDER BY chat_id, last_seq")
      .all() as { chat_id: string; agent_id: string }[];
    const agentsByWorkspace = new Map<string, string[]>();
    for (const item of historyRows) {
      const list = agentsByWorkspace.get(item.chat_id) ?? [];
      list.push(item.agent_id);
      agentsByWorkspace.set(item.chat_id, list);
    }
    const rows = this.db
      .prepare(
        // CROSS JOIN keeps chat_threads as the outer loop; left to itself the planner scans the
        // whole journal instead of looking up each thread's last event.
        `SELECT t.chat_id, t.agent_id, e.kind, e.text, e.created_at
           FROM chat_threads t
           CROSS JOIN chat_events e ON e.chat_id = t.chat_id
            AND e.seq = (SELECT MAX(seq) FROM chat_events WHERE chat_id = t.chat_id)`,
      )
      .all() as Record<string, unknown>[];
    return rows.map((row) => {
      const workspaceId = String(row.chat_id);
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
      .prepare("SELECT acp_agent_id, acp_session_id, config_json FROM chat_threads WHERE chat_id=?")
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
      .prepare("SELECT session_id FROM chat_agent_sessions WHERE chat_id=? AND agent_id=?")
      .get(workspaceId, agentId) as { session_id: string } | undefined;
    return row?.session_id;
  }
  /** How far into the journal this agent has been told about, and when. */
  chatHandoffMark(workspaceId: string, agentId: string): number {
    const row = this.db
      .prepare("SELECT MAX(up_to_seq) AS seq FROM chat_handoffs WHERE chat_id=? AND agent_id=?")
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
        "INSERT INTO chat_handoffs(chat_id, agent_id, up_to_seq, strategy, items, omitted, delivered_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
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
          `INSERT INTO chat_agent_sessions(chat_id, agent_id, session_id) VALUES (?, ?, ?)
           ON CONFLICT(chat_id, agent_id) DO UPDATE SET session_id=excluded.session_id`,
        )
        .run(workspaceId, agentId, sessionId);
    else
      this.db
        .prepare("DELETE FROM chat_agent_sessions WHERE chat_id=? AND agent_id=?")
        .run(workspaceId, agentId);
    this.db
      .prepare(
        `INSERT INTO chat_threads(chat_id, acp_agent_id, acp_session_id) VALUES (?, ?, ?)
         ON CONFLICT(chat_id) DO UPDATE SET acp_agent_id=excluded.acp_agent_id, acp_session_id=excluded.acp_session_id`,
      )
      .run(workspaceId, agentId, sessionId ?? null);
  }
  saveChatConfig(workspaceId: string, config: Record<string, string>): void {
    if (!this.workspace(workspaceId)) return;
    this.db
      .prepare(
        `INSERT INTO chat_threads(chat_id, config_json) VALUES (?, ?)
         ON CONFLICT(chat_id) DO UPDATE SET config_json=excluded.config_json`,
      )
      .run(workspaceId, JSON.stringify(config));
  }
  /** Adds events at the end of a chat and optionally records which agent is selected. */
  appendChat(
    workspaceId: string,
    events: Omit<ChatEvent, "id" | "createdAt">[],
    agentId?: string,
  ): ChatThread {
    if (!this.workspace(workspaceId)) throw new Error("Chat not found.");
    this.db.transaction(() => {
      if (agentId !== undefined)
        this.db
          .prepare(
            "INSERT INTO chat_threads(chat_id, agent_id) VALUES (?, ?) ON CONFLICT(chat_id) DO UPDATE SET agent_id=excluded.agent_id",
          )
          .run(workspaceId, agentId);
      let seq =
        (
          this.db
            .prepare("SELECT MAX(seq) AS seq FROM chat_events WHERE chat_id=?")
            .get(workspaceId) as { seq: number | null }
        ).seq ?? 0;
      for (const event of events) {
        this.db
          .prepare(
            "INSERT INTO chat_events(chat_id, seq, id, kind, text, agent_id, created_at, tool_call_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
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
              `INSERT INTO chat_event_agents(chat_id, agent_id, last_seq) VALUES (?, ?, ?)
                ON CONFLICT(chat_id, agent_id) DO UPDATE SET last_seq=excluded.last_seq`,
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
    this.db.prepare("DELETE FROM chat_events WHERE chat_id=?").run(workspaceId);
    this.db.prepare("DELETE FROM chat_event_agents WHERE chat_id=?").run(workspaceId);
    this.db.prepare("DELETE FROM chat_threads WHERE chat_id=?").run(workspaceId);
    this.db.prepare("DELETE FROM chat_tool_calls WHERE chat_id=?").run(workspaceId);
    this.db.prepare("DELETE FROM chat_agent_sessions WHERE chat_id=?").run(workspaceId);
    this.db.prepare("DELETE FROM chat_handoffs WHERE chat_id=?").run(workspaceId);
    this.db
      .prepare("DELETE FROM delegated_tasks WHERE parent_chat_id=? OR child_chat_id=?")
      .run(workspaceId, workspaceId);
    // Children of a deleted orchestrator stay as ordinary chats.
    this.db.prepare("UPDATE chats SET parent_chat_id=NULL WHERE parent_chat_id=?").run(workspaceId);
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
      .prepare("SELECT preferences_json FROM project_settings WHERE project_path=?")
      .get(repositoryPath) as { preferences_json: string } | undefined;
    return row
      ? JSON.parse(row.preferences_json)
      : { repositoryPath, setupScript: "", copyPaths: [] };
  }
  /** Projects the user added, shown even before they hold a chat. */
  projects(): string[] {
    return (
      this.db.prepare("SELECT path FROM projects ORDER BY added_at, rowid").all() as {
        path: string;
      }[]
    ).map((row) => row.path);
  }
  registerProject(repositoryPath: string): void {
    this.db
      .prepare("INSERT OR IGNORE INTO projects(path, host_id, added_at) VALUES (?, 'local', ?)")
      .run(repositoryPath, Date.now());
  }
  removeProject(repositoryPath: string): void {
    this.db.prepare("DELETE FROM projects WHERE path=?").run(repositoryPath);
  }
  savePreferences(value: ProjectPreferences): void {
    this.db
      .prepare(
        "INSERT INTO project_settings(project_path, preferences_json) VALUES (?, ?) ON CONFLICT(project_path) DO UPDATE SET preferences_json=excluded.preferences_json",
      )
      .run(value.repositoryPath, JSON.stringify(value));
  }
  operations(): WorkspaceOperation[] {
    return (
      this.db
        .prepare("SELECT operation_json FROM worktree_preparations ORDER BY rowid DESC")
        .all() as { operation_json: string }[]
    ).map((row) => JSON.parse(row.operation_json));
  }
  saveOperation(value: WorkspaceOperation): void {
    this.db
      .prepare(
        "INSERT INTO worktree_preparations VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET operation_json=excluded.operation_json",
      )
      .run(value.id, JSON.stringify(value));
  }
  markWorkspaceRemoved(id: string): void {
    const result = this.db
      .prepare("UPDATE chats SET removed_at=? WHERE id=? AND removed_at IS NULL")
      .run(Date.now(), id);
    if (result.changes !== 1) throw new Error("Chat not found.");
  }

  create(workspaceId: string, agentId: string, title?: string): TerminalSession {
    const workspace = this.workspace(workspaceId);
    if (!workspace || workspace.removedAt) throw new Error("This chat is unavailable.");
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
        "INSERT INTO terminal_sessions(id, chat_id, agent_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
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
      workspaceId: String(row.chat_id),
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
      throw new Error("This session's chat is unavailable.");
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
    const row = this.db.prepare("SELECT value FROM desktop_state WHERE key='active_chat'").get() as
      { value: string } | undefined;
    return row?.value;
  }
  setActiveWorkspace(id: string | undefined): void {
    if (!id) {
      this.db.prepare("DELETE FROM desktop_state WHERE key='active_chat'").run();
      return;
    }
    const workspace = this.workspace(id);
    if (!workspace || workspace.removedAt) throw new Error("Choose an available chat.");
    this.db
      .prepare(
        "INSERT INTO desktop_state(key,value) VALUES ('active_chat', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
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

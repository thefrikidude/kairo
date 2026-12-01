import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteTerminalSessionStore } from "./sqlite-terminal-session-store.js";
import { migrateToVersion12 } from "./workspace-migrations.js";

/**
 * A database as version 12 left it, when Kairo still stored workspaces. Tests that need an
 * older version undo the later migrations by hand and set `user_version`.
 */
function legacyDatabase(path: string): Database.Database {
  const db = new Database(path);
  migrateToVersion12(db);
  return db;
}

type LegacyWorkspace = {
  id: string;
  repositoryPath: string;
  directory: string;
  kind?: string;
  branch?: string;
  managed?: boolean;
  chat?: boolean;
  name?: string;
  parentChatId?: string;
  createdAt?: number;
};

function insertWorkspace(db: Database.Database, row: LegacyWorkspace): void {
  db.prepare(
    `INSERT INTO task_workspaces(id, repository_path, directory, kind, branch, managed, chat, name,
      parent_chat_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.repositoryPath,
    row.directory,
    row.kind ?? "folder",
    row.branch ?? null,
    row.managed ? 1 : 0,
    row.chat ? 1 : 0,
    row.name ?? row.id,
    row.parentChatId ?? null,
    row.createdAt ?? 1,
  );
}

const backups = async (root: string) =>
  (await readdir(root)).filter((name) => name.includes(".backup-"));

test("legacy engine tables are dropped once while chat ownership and worktree metadata persist", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-terminal-store-"));
  const path = join(root, "sessions.sqlite");
  const legacy = new Database(path);
  legacy.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY); INSERT INTO sessions VALUES ('old');
    CREATE TABLE messages(content TEXT); INSERT INTO messages VALUES ('legacy transcript');
    CREATE TABLE tasks(id TEXT); INSERT INTO tasks VALUES ('legacy task');`);
  legacy.close();
  let store = await SqliteTerminalSessionStore.open(path);
  try {
    const workspace = store.addChat({
      directory: root,
      projectPath: root,
      kind: "worktree",
      managed: true,
      branch: "task-a",
      baseCommit: "a".repeat(40),
    });
    store.setActiveWorkspace(workspace.id);
    store.close();
    store = await SqliteTerminalSessionStore.open(path);
    assert.equal(store.activeWorkspaceId(), workspace.id);
    assert.equal(store.workspace(workspace.id)!.managed, true);
    assert.equal(store.workspace(workspace.id)!.baseCommit, "a".repeat(40));
    const inspect = new Database(path, { readonly: true });
    assert.deepEqual(
      inspect
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('sessions','messages','tasks','terminal_sessions')",
        )
        .all(),
      [],
    );
    inspect.close();
    store.markWorkspaceRemoved(workspace.id);
    assert.equal(store.workspace(workspace.id)!.branch, "task-a");
    assert.ok(store.workspace(workspace.id)!.removedAt);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("workspace metadata migration is additive and preserves names, pins, tabs and archives on restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-workspace-migrate-"));
  const path = join(root, "state.sqlite");
  const legacy = new Database(path);
  legacy.exec(`CREATE TABLE task_workspaces (
    id TEXT PRIMARY KEY, repository_path TEXT NOT NULL, directory TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL, branch TEXT, base_commit TEXT, managed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, removed_at INTEGER);
    CREATE TABLE terminal_sessions(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL, title TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER, native_session_json TEXT);
    INSERT INTO task_workspaces VALUES ('workspace', '/project', '/project/task', 'worktree', 'kairo/task', 'base-proof', 1, 123, NULL);
    INSERT INTO terminal_sessions VALUES ('session', 'workspace', 'codex', 'Agent', 123, 123, NULL, '{"id":"native-proof"}');`);
  legacy.close();
  let store = await SqliteTerminalSessionStore.open(path);
  try {
    assert.equal(store.workspace("workspace")?.name, "kairo/task");
    assert.equal(store.workspace("workspace")?.projectPath, "/project");
    store.updateWorkspace("workspace", {
      name: "Task name",
      pinned: true,
      archivedAt: 456,
      lastTab: "terminal:t1",
    });
    store.savePreferences({
      repositoryPath: "/project",
      setupScript: "pnpm install",
      copyPaths: [".env"],
      baseRef: "main",
    });
    store.close();
    store = await SqliteTerminalSessionStore.open(path);
    assert.equal(store.workspace("workspace")?.baseCommit, "base-proof");
    assert.equal(store.workspace("workspace")?.name, "Task name");
    assert.equal(store.workspace("workspace")?.lastTab, "terminal:t1");
    assert.equal(store.workspace("workspace")?.pinned, true);
    assert.equal(store.workspace("workspace")?.archivedAt, 456);
    assert.equal(store.preferences("/project").setupScript, "pnpm install");
    store.updateWorkspace("workspace", { archivedAt: null });
    assert.equal(store.workspace("workspace")?.archivedAt, undefined);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("numbered migration finds chats made before the flag by their folder and drops terminal_sessions", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-chat-migrate-"));
  const path = join(root, "state.sqlite");
  const legacy = new Database(path);
  legacy.exec(`CREATE TABLE task_workspaces (
    id TEXT PRIMARY KEY, repository_path TEXT NOT NULL, directory TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL, branch TEXT, base_commit TEXT, managed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, removed_at INTEGER);
    CREATE TABLE terminal_sessions(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL, title TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER, native_session_json TEXT);
    INSERT INTO task_workspaces VALUES ('chat-1', '${join(root, "chats")}', '${join(root, "chats", "aaaa")}', 'folder', NULL, NULL, 0, 1, NULL);
    INSERT INTO task_workspaces VALUES ('project-1', '/project', '/project', 'folder', NULL, NULL, 0, 2, NULL);
    INSERT INTO terminal_sessions VALUES ('session', 'project-1', 'codex', 'Agent', 1, 1, NULL, NULL);`);
  legacy.close();
  let store = await SqliteTerminalSessionStore.open(path);
  try {
    // Chats made before the flag are recognised by where they live: they have no project.
    assert.equal(store.workspace("chat-1")?.projectPath, undefined);
    assert.equal(store.workspace("project-1")?.projectPath, "/project");
    assert.deepEqual(store.projects(), ["/project"]);
    store.close();
    // Opening again must not repeat the migration.
    store = await SqliteTerminalSessionStore.open(path);
    assert.equal(store.workspace("chat-1")?.projectPath, undefined);
    assert.equal(store.workspace("project-1")?.projectPath, "/project");
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("chat history is ordered, keeps the selected agent, imports older threads once and goes with its chat", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-chat-events-"));
  const store = await SqliteTerminalSessionStore.open(join(root, "state.sqlite"));
  try {
    const chat = store.addChat({
      directory: "/state/chats/one",
      kind: "folder",
      managed: false,
    });
    assert.deepEqual(store.chatThread(chat.id), { agentId: undefined, events: [] });
    store.appendChat(chat.id, [{ kind: "user", text: "hello" }], "claude");
    const thread = store.appendChat(chat.id, [
      { kind: "notice", text: "not delivered" },
      { kind: "switch", text: "Switched to Codex", agentId: "codex" },
    ]);
    assert.equal(thread.agentId, "claude");
    assert.deepEqual(
      thread.events.map((event) => [event.kind, event.text]),
      [
        ["user", "hello"],
        ["notice", "not delivered"],
        ["switch", "Switched to Codex"],
      ],
    );
    assert.equal(thread.events[2]!.agentId, "codex");
    // A thread that already has history is never overwritten by an import.
    store.importChat(chat.id, {
      agentId: "codex",
      events: [{ id: "", kind: "user", text: "old", createdAt: 0 }],
    });
    assert.equal(store.chatThread(chat.id).events.length, 3);
    const other = store.addChat({
      directory: "/state/chats/two",
      kind: "folder",
      managed: false,
    });
    store.importChat(other.id, {
      agentId: "codex",
      events: [{ id: "", kind: "user", text: "kept", createdAt: 0 }],
    });
    assert.equal(store.chatThread(other.id).agentId, "codex");
    assert.equal(store.chatThread(other.id).events[0]?.text, "kept");
    assert.throws(() => store.appendChat("missing", []), /Chat not found/);
    store.deleteChat(chat.id);
    assert.deepEqual(store.chatThread(chat.id).events, []);
    assert.equal(store.chatThread(other.id).events.length, 1);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a chat keeps its agent session and chosen settings across a restart without touching its history", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-chat-agent-state-"));
  const path = join(root, "state.sqlite");
  let store = await SqliteTerminalSessionStore.open(path);
  try {
    const chat = store.addChat({
      directory: "/state/chats/state",
      kind: "folder",
      managed: false,
    });
    assert.deepEqual(store.chatAgentState(chat.id), {
      agentId: undefined,
      sessionId: undefined,
      config: {},
    });
    store.appendChat(chat.id, [{ kind: "user", text: "hello" }], "claude");
    store.saveChatAgentSession(chat.id, "claude", "session-1");
    store.saveChatConfig(chat.id, { model: "opus" });
    // Saving the agent's state must not change the selected agent or the history.
    assert.equal(store.chatThread(chat.id).agentId, "claude");
    assert.equal(store.chatThread(chat.id).events.length, 1);
    store.close();
    store = await SqliteTerminalSessionStore.open(path);
    assert.deepEqual(store.chatAgentState(chat.id), {
      agentId: "claude",
      sessionId: "session-1",
      config: { model: "opus" },
    });
    // Appending later does not erase the saved state either.
    store.appendChat(chat.id, [{ kind: "user", text: "again" }], "claude");
    assert.equal(store.chatAgentState(chat.id).sessionId, "session-1");
    store.deleteChat(chat.id);
    assert.equal(store.chatAgentState(chat.id).sessionId, undefined);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("agent commands are remembered per folder with an agent-wide fallback", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-agent-commands-"));
  const path = join(root, "state.sqlite");
  let store = await SqliteTerminalSessionStore.open(path);
  try {
    assert.equal(store.agentCommands("claude", "/project"), undefined);
    store.saveAgentCommands("claude", "/project", [{ name: "deploy", description: "Ship it" }]);
    store.saveAgentCommands("claude", "", [{ name: "compact", description: "Summarise" }]);
    store.close();
    store = await SqliteTerminalSessionStore.open(path);
    // The folder's own list wins; any other folder gets the agent-wide one; other agents get none.
    assert.deepEqual(store.agentCommands("claude", "/project")?.[0]?.name, "deploy");
    assert.deepEqual(store.agentCommands("claude", "/elsewhere")?.[0]?.name, "compact");
    assert.equal(store.agentCommands("codex", "/project"), undefined);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("tasks and parent links are added to a version 4 database, and survive a restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-task-migrate-"));
  const path = join(root, "state.sqlite");
  // Build the database as version 4 left it: a chat whose agent conversation is in its thread row.
  const legacy = legacyDatabase(path);
  insertWorkspace(legacy, {
    id: "parent",
    repositoryPath: join(root, "parent"),
    directory: join(root, "parent"),
    chat: true,
  });
  legacy
    .prepare(
      "INSERT INTO chat_events(workspace_id, seq, id, kind, text, created_at) VALUES ('parent', 1, 'e1', 'user', 'keep me', 1)",
    )
    .run();
  legacy
    .prepare(
      "INSERT INTO chat_threads(workspace_id, agent_id, acp_agent_id, acp_session_id) VALUES ('parent', 'claude', 'claude', 's1')",
    )
    .run();
  legacy.exec(
    `DROP TABLE chat_agent_sessions; DROP TABLE chat_handoffs; DROP TABLE agent_choices; DROP TABLE chat_tool_calls; ALTER TABLE chat_events DROP COLUMN tool_call_id; DROP TABLE agent_config; DROP TABLE delegated_tasks; ALTER TABLE task_workspaces DROP COLUMN parent_chat_id; ALTER TABLE task_workspaces DROP COLUMN host_id; DROP TABLE remote_workspaces; DROP TABLE hosts; DROP TABLE chat_event_agents;`,
  );
  legacy.pragma("user_version = 4");
  legacy.close();
  const parent = { id: "parent" };
  let store = await SqliteTerminalSessionStore.open(path);
  const make = (directory: string, parentChatId?: string) =>
    store.addChat({ directory, kind: "folder", managed: false, parentChatId });
  try {
    assert.equal(store.chatThread(parent.id).events[0]?.text, "keep me");
    assert.equal(store.chatThread(parent.id).events[0]?.seq, 1);
    // Each agent's own conversation is kept, starting from the one saved before.
    assert.equal(store.chatAgentSession(parent.id, "claude"), "s1");
    assert.equal(store.chatAgentSession(parent.id, "codex"), undefined);
    store.saveChatAgentSession(parent.id, "codex", "s2");
    assert.equal(store.chatAgentSession(parent.id, "claude"), "s1");
    store.saveChatHandoff(parent.id, {
      agentId: "codex",
      upToSeq: 3,
      strategy: "full",
      items: 2,
      omitted: 0,
    });
    assert.equal(store.chatHandoffMark(parent.id, "codex"), 3);
    assert.equal(store.chatHandoffMark(parent.id, "claude"), 0);
    store.saveAgentChoice("codex", "model", "gpt-6-luna");
    store.saveAgentChoice("codex", "model", "gpt-5.6-luna");
    assert.deepEqual(store.agentChoices("codex"), { model: "gpt-5.6-luna" });
    const child = make(join(root, "child"), parent.id);
    const task = store.createTask({
      id: "t1",
      parentChatId: parent.id,
      childChatId: child.id,
      title: "Do it",
      status: "queued",
      requestId: "r1",
      workDirectory: root,
    });
    assert.throws(
      () => store.createTask({ ...task, id: "t2", childChatId: "other" }),
      /UNIQUE/,
      "one request id makes one task per parent",
    );
    store.updateTask("t1", { status: "completed", summary: "Done", finishedAt: 5 });
    store.close();
    // Opening again must not repeat the migration or lose anything.
    store = await SqliteTerminalSessionStore.open(path);
    assert.equal(store.workspace(child.id)?.parentChatId, parent.id);
    assert.deepEqual(
      [store.task("t1")?.status, store.task("t1")?.summary, store.taskByChild(child.id)?.id],
      ["completed", "Done", "t1"],
    );
    assert.equal(store.taskByRequest(parent.id, "r1")?.id, "t1");
    // Deleting the parent removes its tasks and leaves the child as an ordinary chat.
    store.deleteChat(parent.id);
    assert.equal(store.task("t1"), undefined);
    assert.equal(store.workspace(child.id)?.parentChatId, undefined);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("an agent's settings are remembered so a chat can show them before the agent starts", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-agent-config-"));
  const path = join(root, "state.sqlite");
  let store = await SqliteTerminalSessionStore.open(path);
  try {
    assert.equal(store.agentConfig("claude"), undefined);
    const options = [
      {
        id: "model",
        name: "Model",
        current: "sonnet",
        values: [{ value: "sonnet", name: "Sonnet" }],
      },
    ];
    store.saveAgentConfig("claude", options);
    store.saveAgentConfig("claude", [{ ...options[0]!, current: "haiku" }]);
    store.close();
    store = await SqliteTerminalSessionStore.open(path);
    assert.equal(store.agentConfig("claude")?.[0]?.current, "haiku");
    assert.equal(store.agentConfig("codex"), undefined);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("chat summaries give each conversation's last message", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-chat-summaries-"));
  const store = await SqliteTerminalSessionStore.open(join(root, "state.sqlite"));
  try {
    const make = (directory: string) =>
      store.addChat({
        directory,
        kind: "folder",
        managed: false,
      });
    const a = make(join(root, "a"));
    const b = make(join(root, "b"));
    make(join(root, "empty"));
    store.appendChat(
      a.id,
      [
        { kind: "user", text: "first" },
        { kind: "agent", text: "from claude", agentId: "claude" },
      ],
      "claude",
    );
    store.appendChat(a.id, [{ kind: "agent", text: "last of a", agentId: "codex" }], "codex");
    store.appendChat(b.id, [{ kind: "user", text: "only of b" }], "codex");
    const summaries = store.chatSummaries().sort((x, y) => x.lastText!.localeCompare(y.lastText!));
    assert.deepEqual(
      summaries.map((entry) => [
        entry.workspaceId,
        entry.agentId,
        entry.agentIds,
        entry.lastKind,
        entry.lastText,
      ]),
      [
        [a.id, "codex", ["claude", "codex"], "agent", "last of a"],
        [b.id, "codex", ["codex"], "user", "only of b"],
      ],
    );
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a tool call's record is linked to its chat event, updated in place, and cut off by a restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-tool-calls-"));
  const path = join(root, "state.sqlite");
  let store = await SqliteTerminalSessionStore.open(path);
  try {
    const chat = store.addChat({
      directory: join(root, "c"),
      kind: "folder",
      managed: false,
    });
    store.appendChat(
      chat.id,
      [
        { kind: "user", text: "build it" },
        { kind: "tool_call", text: "Terminal", toolCallId: "t1" },
        { kind: "tool_call", text: "Terminal", toolCallId: "t2" },
      ],
      "claude",
    );
    store.saveToolCall(chat.id, {
      id: "t1",
      status: "running",
      command: "pnpm build",
      startedAt: 10,
    });
    store.saveToolCall(chat.id, {
      id: "t1",
      status: "completed",
      command: "pnpm build",
      description: "Build",
      output: "done",
      startedAt: 10,
      finishedAt: 20,
    });
    store.saveToolCall(chat.id, { id: "t2", status: "running", command: "sleep 9", startedAt: 30 });
    const events = store.chatThread(chat.id).events;
    assert.equal(events[0]!.tool, undefined);
    assert.deepEqual(
      [
        events[1]!.toolCallId,
        events[1]!.tool?.status,
        events[1]!.tool?.output,
        events[1]!.tool?.description,
      ],
      ["t1", "completed", "done", "Build"],
    );
    // A restart cuts off what was still running and leaves finished calls alone.
    store.close();
    store = await SqliteTerminalSessionStore.open(path);
    store.interruptToolCalls();
    const after = store.chatThread(chat.id).events;
    assert.equal(after[1]!.tool?.status, "completed");
    assert.equal(after[2]!.tool?.status, "interrupted");
    store.deleteChat(chat.id);
    assert.deepEqual(store.toolCalls(chat.id), []);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a database from before hosts existed opens with every chat on the local host, once", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-terminal-store-"));
  const path = join(root, "sessions.sqlite");
  // Build the database as version 9 left it, before workspaces had a host.
  const legacy = legacyDatabase(path);
  insertWorkspace(legacy, { id: "workspace", repositoryPath: root, directory: root });
  legacy.exec(
    "ALTER TABLE task_workspaces DROP COLUMN host_id; DROP TABLE remote_workspaces; DROP TABLE hosts; DROP TABLE chat_event_agents;",
  );
  legacy.pragma("user_version = 9");
  legacy.close();
  let store = await SqliteTerminalSessionStore.open(path);
  try {
    assert.equal(store.workspace("workspace")?.hostId, "local");
    store.close();
    // Opening again must not repeat the migration or change the host.
    store = await SqliteTerminalSessionStore.open(path);
    assert.equal(store.workspace("workspace")?.hostId, "local");
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("chat agent order survives a version 11 database and later appends", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-chat-agents-"));
  const path = join(root, "state.sqlite");
  // Build the database as version 11 left it, before the agent list was kept on append.
  const legacy = legacyDatabase(path);
  for (const id of ["a", "b"])
    insertWorkspace(legacy, {
      id,
      repositoryPath: root,
      directory: join(root, id),
      chat: true,
    });
  legacy.exec(`
    INSERT INTO chat_threads(workspace_id, agent_id) VALUES ('a', 'claude'), ('b', 'opencode');
    INSERT INTO chat_events(workspace_id, seq, id, kind, text, agent_id, created_at)
      VALUES ('a', 1, 'e1', 'agent', 'one', 'claude', 1), ('a', 2, 'e2', 'agent', 'two', 'codex', 2),
             ('a', 3, 'e3', 'agent', 'three', 'claude', 3), ('b', 1, 'e4', 'agent', 'only', 'opencode', 4);
    DROP TABLE chat_event_agents;`);
  legacy.pragma("user_version = 11");
  legacy.close();
  const store = await SqliteTerminalSessionStore.open(path);
  const agents = () =>
    Object.fromEntries(store.chatSummaries().map((entry) => [entry.workspaceId, entry.agentIds]));
  try {
    assert.deepEqual(agents(), { a: ["codex", "claude"], b: ["opencode"] });
    // The selected agent goes last even when another agent wrote more recently.
    store.appendChat("a", [{ kind: "agent", text: "four", agentId: "codex" }], "claude");
    assert.deepEqual(agents().a, ["codex", "claude"]);
    store.appendChat("a", [{ kind: "user", text: "five" }], "codex");
    assert.deepEqual(agents().a, ["claude", "codex"]);
    store.deleteChat("b");
    store.appendChat("b", [{ kind: "agent", text: "again", agentId: "claude" }], "claude");
    assert.deepEqual(agents().b, ["claude"]);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a new chat is on the local host, and adding the same folder again makes another chat", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-terminal-store-"));
  const path = join(root, "sessions.sqlite");
  let store = await SqliteTerminalSessionStore.open(path);
  try {
    const input = { directory: root, projectPath: root, kind: "folder", managed: false } as const;
    const first = store.addChat(input);
    assert.equal(first.hostId, "local");
    store.close();
    store = await SqliteTerminalSessionStore.open(path);
    const second = store.addChat({ ...input, name: "Second" });
    // Chats share a project folder; each keeps its own identity and name.
    assert.notEqual(second.id, first.id);
    assert.deepEqual(
      store.workspaces().map((chat) => [chat.id, chat.directory, chat.name]),
      [
        [second.id, root, "Second"],
        [first.id, root, first.name],
      ],
    );
    assert.deepEqual(store.projects(), [root]);
    assert.equal(store.workspace(first.id)?.hostId, "local");
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a version 10 database gains the local host once, and no other host", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-terminal-store-"));
  const path = join(root, "sessions.sqlite");
  // Build the database as version 10 left it, before the hosts table existed.
  const legacy = legacyDatabase(path);
  legacy.exec(
    "DROP TABLE IF EXISTS remote_workspaces; DROP TABLE IF EXISTS hosts; DROP TABLE chat_event_agents;",
  );
  legacy.pragma("user_version = 10");
  legacy.close();
  let store = await SqliteTerminalSessionStore.open(path);
  try {
    assert.deepEqual(
      store.hosts().map((host) => [host.id, host.kind]),
      [["local", "local"]],
    );
    store.close();
    store = await SqliteTerminalSessionStore.open(path);
    assert.equal(store.hosts().length, 1);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("an added host is listed with its details and survives a restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-terminal-store-"));
  const path = join(root, "sessions.sqlite");
  let store = await SqliteTerminalSessionStore.open(path);
  try {
    const added = store.addHost({ id: "box-1", name: "Sandbox one", kind: "docker" });
    assert.deepEqual([added.id, added.name, added.kind], ["box-1", "Sandbox one", "docker"]);
    store.close();
    store = await SqliteTerminalSessionStore.open(path);
    assert.deepEqual(
      store.hosts().map((host) => [host.id, host.name, host.kind]),
      [
        ["local", "This computer", "local"],
        ["box-1", "Sandbox one", "docker"],
      ],
    );
    assert.throws(() => store.addHost({ id: "box-1", name: "Again", kind: "docker" }), /UNIQUE/);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("replacing a host's cached workspaces swaps only that host's list", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-terminal-store-"));
  const path = join(root, "sessions.sqlite");
  let store = await SqliteTerminalSessionStore.open(path);
  try {
    store.addHost({ id: "box-1", name: "One", kind: "docker" });
    store.addHost({ id: "box-2", name: "Two", kind: "docker" });
    store.replaceRemoteWorkspaces("box-1", [
      { id: "a", name: "Fix login", branch: "fix-login", lastActiveAt: 10 },
      { id: "b", name: "Docs" },
    ]);
    store.replaceRemoteWorkspaces("box-2", [{ id: "a", name: "Same id, other host" }]);
    store.replaceRemoteWorkspaces("box-1", [{ id: "c", name: "New list", lastActiveAt: 20 }]);
    store.close();
    store = await SqliteTerminalSessionStore.open(path);
    assert.deepEqual(store.remoteWorkspaces("box-1"), [
      { id: "c", hostId: "box-1", name: "New list", lastActiveAt: 20 },
    ]);
    assert.deepEqual(
      store.remoteWorkspaces("box-2").map((item) => item.name),
      ["Same id, other host"],
    );
    assert.throws(() => store.replaceRemoteWorkspaces("nope", [{ id: "x", name: "X" }]), /FOREIGN/);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("agent orchestration setting persists across restarts", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-orchestrator-pref-"));
  const path = join(root, "sessions.sqlite");
  let store = await SqliteTerminalSessionStore.open(path);
  try {
    assert.equal(store.orchestratorEnabled(), undefined);
    store.setOrchestratorEnabled(true);
    store.close();
    store = await SqliteTerminalSessionStore.open(path);
    assert.equal(store.orchestratorEnabled(), true);
    store.setOrchestratorEnabled(false);
    assert.equal(store.orchestratorEnabled(), false);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("workspaces become chats in their projects, keeping history, terminals and tasks, after a backup", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-chats-migrate-"));
  const path = join(root, "sessions.sqlite");
  const chats = join(root, "chats");
  const legacy = legacyDatabase(path);
  insertWorkspace(legacy, {
    id: "chat",
    repositoryPath: chats,
    directory: join(chats, "a"),
    chat: true,
  });
  // Made before chats had a flag: only its folder says it is a chat.
  insertWorkspace(legacy, { id: "old-chat", repositoryPath: chats, directory: join(chats, "b") });
  insertWorkspace(legacy, {
    id: "checkout",
    repositoryPath: "/repo",
    directory: "/repo",
    kind: "checkout",
    branch: "main",
    createdAt: 2,
  });
  insertWorkspace(legacy, {
    id: "worktree",
    repositoryPath: "/repo",
    directory: "/repo-trees/feature",
    kind: "worktree",
    branch: "kairo/feature",
    managed: true,
    name: "Feature",
    createdAt: 3,
  });
  insertWorkspace(legacy, { id: "terminals", repositoryPath: "/other", directory: "/other" });
  // A delegated child that ran in its own private folder.
  insertWorkspace(legacy, {
    id: "child",
    repositoryPath: chats,
    directory: join(chats, "c"),
    chat: true,
    parentChatId: "worktree",
  });
  legacy.exec(`
    INSERT INTO terminal_sessions(id, workspace_id, agent_id, title, created_at, updated_at, native_session_json)
      VALUES ('s1', 'checkout', 'codex', 'Codex', 1, 1, '{"id":"native-1"}'),
             ('s2', 'worktree', 'claude', 'Claude', 1, 1, '{"id":"native-2"}'),
             ('s3', 'terminals', 'codex', 'Shell', 1, 1, NULL);
    INSERT INTO chat_threads(workspace_id, agent_id) VALUES ('chat', 'claude'), ('child', 'codex');
    INSERT INTO chat_events(workspace_id, seq, id, kind, text, agent_id, created_at)
      VALUES ('chat', 1, 'e1', 'user', 'hello', 'claude', 1), ('chat', 2, 'e2', 'agent', 'hi', 'claude', 2),
             ('child', 1, 'e3', 'user', 'do the task', 'codex', 3);
    INSERT INTO chat_agent_sessions(workspace_id, agent_id, session_id) VALUES ('chat', 'claude', 'acp-1');
    INSERT INTO delegated_tasks(id, parent_chat_id, child_chat_id, title, status, work_directory, created_at)
      VALUES ('t1', 'worktree', 'child', 'Task', 'running', '/repo-trees/feature', 1);
    INSERT INTO registered_projects(repository_path, added_at) VALUES ('/repo', 1);
    INSERT INTO workspace_projects(repository_path, preferences_json)
      VALUES ('/repo', '{"repositoryPath":"/repo","setupScript":"pnpm install","copyPaths":[]}');
    INSERT INTO chat_event_agents(workspace_id, agent_id, last_seq) VALUES ('chat', 'claude', 2);
    INSERT INTO desktop_state(key, value) VALUES ('active_workspace', 'worktree');`);
  legacy.close();

  const check = (store: SqliteTerminalSessionStore) => {
    const byId = new Map(store.workspaces().map((chat) => [chat.id, chat]));
    assert.deepEqual(
      ["chat", "old-chat", "checkout", "worktree", "terminals", "child"].map((id) => [
        id,
        byId.get(id)?.projectPath,
      ]),
      [
        ["chat", undefined],
        ["old-chat", undefined],
        ["checkout", "/repo"],
        ["worktree", "/repo"],
        ["terminals", "/other"],
        // A child runs for its parent's project, wherever its folder is.
        ["child", "/repo"],
      ],
    );
    assert.equal(byId.size, 6);
    assert.equal(byId.get("worktree")?.name, "Feature");
    assert.equal(byId.get("worktree")?.managed, true);
    assert.equal(byId.get("worktree")?.branch, "kairo/feature");
    assert.equal(byId.get("child")?.parentChatId, "worktree");
    assert.ok([...byId.values()].every((chat) => chat.hostId === "local"));
    assert.deepEqual(
      store.chatThread("chat").events.map((event) => event.text),
      ["hello", "hi"],
    );
    assert.equal(store.chatThread("chat").agentId, "claude");
    assert.equal(store.chatThread("child").events[0]?.text, "do the task");
    assert.equal(store.chatAgentSession("chat", "claude"), "acp-1");
    assert.deepEqual(
      store.chatSummaries().find((entry) => entry.workspaceId === "chat")?.agentIds,
      ["claude"],
    );
    assert.equal(store.taskByChild("child")?.parentChatId, "worktree");
    assert.deepEqual([...store.projects()].sort(), ["/other", "/repo"]);
    assert.equal(store.preferences("/repo").setupScript, "pnpm install");
    assert.equal(store.activeWorkspaceId(), "worktree");
  };

  let store = await SqliteTerminalSessionStore.open(path);
  try {
    check(store);
    const saved = await backups(root);
    assert.equal(saved.length, 1);
    assert.match(saved[0]!, /^sessions\.sqlite\.backup-v12-/);
    // The backup is the database exactly as it was, so it can be put back by hand.
    const backup = new Database(join(root, saved[0]!), { readonly: true });
    assert.equal(backup.pragma("user_version", { simple: true }), 12);
    assert.deepEqual(backup.prepare("SELECT count(*) AS n FROM task_workspaces").get(), { n: 6 });
    backup.close();
    store.close();
    // Opening again neither migrates nor backs up again.
    store = await SqliteTerminalSessionStore.open(path);
    check(store);
    assert.equal((await backups(root)).length, 1);
    const inspect = new Database(path, { readonly: true });
    assert.equal(inspect.pragma("user_version", { simple: true }), 14);
    assert.deepEqual(
      inspect
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('task_workspaces','remote_workspaces','registered_projects','workspace_projects','workspace_operations','terminal_sessions')",
        )
        .all(),
      [],
    );
    inspect.close();
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("version 13 database migrates to version 14 by dropping terminal_sessions and session state while keeping chats", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-v13-migrate-"));
  const path = join(root, "sessions.sqlite");
  // Build a fresh v14 database, then recreate the v13 artifacts and step user_version back to 13.
  let store = await SqliteTerminalSessionStore.open(path);
  const first = store.addChat({
    directory: "/repo",
    projectPath: "/repo",
    kind: "checkout",
    managed: false,
    name: "First chat",
  });
  const second = store.addChat({
    directory: "/repo",
    projectPath: "/repo",
    kind: "checkout",
    managed: false,
    name: "Second chat",
  });
  store.appendChat(first.id, [{ kind: "user", text: "keep history" }], "claude");
  store.updateWorkspace(first.id, { lastTab: "session:old-agent" });
  store.updateWorkspace(second.id, { lastTab: "terminal:shell-1" });
  store.setActiveWorkspace(first.id);
  store.close();

  const v13 = new Database(path);
  v13.exec(`
    CREATE TABLE terminal_sessions(
      id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, agent_id TEXT NOT NULL,
      title TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    INSERT INTO terminal_sessions VALUES ('old-agent', '${first.id}', 'codex', 'Codex', 1, 1);
    INSERT INTO desktop_state(key, value) VALUES ('active_session', 'old-agent');
  `);
  v13.pragma("user_version = 13");
  v13.close();

  store = await SqliteTerminalSessionStore.open(path);
  try {
    const saved = await backups(root);
    assert.equal(saved.length, 1);
    assert.match(saved[0]!, /^sessions\.sqlite\.backup-v13-/);
    assert.equal(store.activeWorkspaceId(), first.id);
    assert.equal(store.workspace(first.id)?.lastTab, undefined);
    assert.equal(store.workspace(second.id)?.lastTab, "terminal:shell-1");
    assert.equal(store.chatThread(first.id).events[0]?.text, "keep history");
    const inspect = new Database(path, { readonly: true });
    assert.equal(inspect.pragma("user_version", { simple: true }), 14);
    assert.deepEqual(
      inspect
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='terminal_sessions'")
        .all(),
      [],
    );
    assert.equal(
      inspect.prepare("SELECT value FROM desktop_state WHERE key='active_session'").get(),
      undefined,
    );
    inspect.close();
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a new database is not backed up", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-fresh-"));
  const path = join(root, "sessions.sqlite");
  let store = await SqliteTerminalSessionStore.open(path);
  try {
    store.addChat({ directory: root, kind: "folder", managed: false });
    store.close();
    store = await SqliteTerminalSessionStore.open(path);
    assert.deepEqual(await backups(root), []);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

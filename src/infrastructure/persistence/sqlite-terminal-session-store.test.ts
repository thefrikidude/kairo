import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteTerminalSessionStore } from "./sqlite-terminal-session-store.js";

test("terminal migration deletes legacy chat data once and preserves workspace ownership and native sessions", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-terminal-store-"));
  const path = join(root, "sessions.sqlite");
  const legacy = new Database(path);
  legacy.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY); INSERT INTO sessions VALUES ('old');
    CREATE TABLE messages(content TEXT); INSERT INTO messages VALUES ('legacy transcript');
    CREATE TABLE tasks(id TEXT); INSERT INTO tasks VALUES ('legacy task');`);
  legacy.close();
  let store = await SqliteTerminalSessionStore.open(path);
  try {
    const workspace = store.registerWorkspace({
      directory: root,
      repositoryPath: root,
      kind: "worktree",
      managed: true,
      branch: "task-a",
      baseCommit: "a".repeat(40),
    });
    const session = store.create(workspace.id, "codex");
    store.rename(session.id, "Fix the bug");
    store.setNativeSession(session.id, { id: "native-123" });
    store.setActiveSession(session.id);
    store.markStarted(session.id, 1234567890000);
    store.close();
    store = await SqliteTerminalSessionStore.open(path);
    assert.equal(store.list().length, 1);
    assert.equal(store.get(session.id)!.title, "Fix the bug");
    assert.equal(store.get(session.id)!.lastStartedAt, 1234567890000);
    assert.equal(store.get(session.id)!.nativeSession!.id, "native-123");
    assert.equal(store.activeSessionId(), session.id);
    assert.equal(store.activeWorkspaceId(), workspace.id);
    assert.equal(store.workspace(workspace.id)!.managed, true);
    assert.equal(store.workspace(workspace.id)!.baseCommit, "a".repeat(40));
    const inspect = new Database(path, { readonly: true });
    assert.deepEqual(
      inspect
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('sessions','messages','tasks')",
        )
        .all(),
      [],
    );
    inspect.close();
    store.archive(session.id);
    assert.equal(store.list().length, 0);
    assert.equal(store.list(true).length, 1);
    store.restore(session.id);
    assert.equal(store.list().length, 1);
    store.markWorkspaceRemoved(workspace.id);
    assert.throws(() => store.create(workspace.id, "codex"), /unavailable/);
    assert.throws(() => store.restore(session.id), /unavailable/);
    store.delete(session.id);
    assert.equal(store.activeSessionId(), undefined);
    assert.equal(store.workspace(workspace.id)!.branch, "task-a");
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("workspace metadata migration is additive and preserves names, pins, tabs, archives and native identity on restart", async () => {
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
    store.setActiveSession("session");
    store.updateWorkspace("workspace", { name: "Task name", pinned: true, archivedAt: 456 });
    store.savePreferences({
      repositoryPath: "/project",
      setupScript: "pnpm install",
      copyPaths: [".env"],
      baseRef: "main",
    });
    store.close();
    store = await SqliteTerminalSessionStore.open(path);
    assert.equal(store.get("session")?.nativeSession?.id, "native-proof");
    assert.equal(store.get("session")?.archivedAt, undefined);
    assert.equal(store.workspace("workspace")?.baseCommit, "base-proof");
    assert.equal(store.workspace("workspace")?.name, "Task name");
    assert.equal(store.workspace("workspace")?.lastTab, "session:session");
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

test("numbered migration adds transport, chat flag and chat history to an older database exactly once", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-chat-migrate-"));
  const path = join(root, "state.sqlite");
  const legacy = new Database(path);
  legacy.exec(`CREATE TABLE task_workspaces (
    id TEXT PRIMARY KEY, repository_path TEXT NOT NULL, directory TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL, branch TEXT, base_commit TEXT, managed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, removed_at INTEGER);
    CREATE TABLE terminal_sessions(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL, title TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER, native_session_json TEXT);
    INSERT INTO task_workspaces VALUES ('chat-1', '/state/chats', '/state/chats/aaaa', 'folder', NULL, NULL, 0, 1, NULL);
    INSERT INTO task_workspaces VALUES ('project-1', '/project', '/project', 'folder', NULL, NULL, 0, 2, NULL);
    INSERT INTO terminal_sessions VALUES ('session', 'project-1', 'codex', 'Agent', 1, 1, NULL, NULL);`);
  legacy.close();
  let store = await SqliteTerminalSessionStore.open(path);
  try {
    assert.equal(store.get("session")?.transport, "pty");
    assert.equal(store.get("session")?.delegatedFrom, undefined);
    // Chats made before the flag are recognised by where they live, and projects are not.
    store.markChats("/state/chats");
    assert.equal(store.workspace("chat-1")?.chat, true);
    assert.equal(store.workspace("project-1")?.chat, false);
    store.close();
    // Opening again must not repeat the migration.
    store = await SqliteTerminalSessionStore.open(path);
    assert.equal(store.workspace("chat-1")?.chat, true);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("chat history is ordered, keeps the selected agent, imports older threads once and goes with its chat", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-chat-events-"));
  const store = await SqliteTerminalSessionStore.open(join(root, "state.sqlite"));
  try {
    const chat = store.registerWorkspace({
      repositoryPath: "/state/chats",
      directory: "/state/chats/one",
      kind: "folder",
      managed: false,
      chat: true,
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
    const other = store.registerWorkspace({
      repositoryPath: "/state/chats",
      directory: "/state/chats/two",
      kind: "folder",
      managed: false,
      chat: true,
    });
    store.importChat(other.id, {
      agentId: "codex",
      events: [{ id: "", kind: "user", text: "kept", createdAt: 0 }],
    });
    assert.equal(store.chatThread(other.id).agentId, "codex");
    assert.equal(store.chatThread(other.id).events[0]?.text, "kept");
    assert.throws(() => store.appendChat("missing", []), /Workspace not found/);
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
    const chat = store.registerWorkspace({
      repositoryPath: "/state/chats",
      directory: "/state/chats/state",
      kind: "folder",
      managed: false,
      chat: true,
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
  let store = await SqliteTerminalSessionStore.open(path);
  const make = (directory: string, parentChatId?: string) =>
    store.registerWorkspace({
      repositoryPath: root,
      directory,
      kind: "folder",
      managed: false,
      chat: true,
      parentChatId,
    });
  const parent = make(join(root, "parent"));
  store.appendChat(parent.id, [{ kind: "user", text: "keep me" }], "claude");
  store.close();
  // Put the database back to how version 4 left it.
  const legacy = new Database(path);
  legacy.exec(
    `DROP TABLE chat_agent_sessions; DROP TABLE chat_handoffs; DROP TABLE agent_choices; DROP TABLE chat_tool_calls; ALTER TABLE chat_events DROP COLUMN tool_call_id; DROP TABLE agent_config; DROP TABLE delegated_tasks; ALTER TABLE task_workspaces DROP COLUMN parent_chat_id; ALTER TABLE task_workspaces DROP COLUMN host_id; DROP TABLE remote_workspaces; DROP TABLE hosts;`,
  );
  // A version 4 chat keeps its agent's conversation in the thread row.
  legacy
    .prepare(
      "UPDATE chat_threads SET acp_agent_id='claude', acp_session_id='s1' WHERE workspace_id=?",
    )
    .run(parent.id);
  legacy.pragma("user_version = 4");
  legacy.close();
  store = await SqliteTerminalSessionStore.open(path);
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
      store.registerWorkspace({
        repositoryPath: root,
        directory,
        kind: "folder",
        managed: false,
        chat: true,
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
    const chat = store.registerWorkspace({
      repositoryPath: root,
      directory: join(root, "c"),
      kind: "folder",
      managed: false,
      chat: true,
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

test("a database from before hosts existed opens with every workspace on the local host, once", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-terminal-store-"));
  const path = join(root, "sessions.sqlite");
  let store = await SqliteTerminalSessionStore.open(path);
  const workspace = store.registerWorkspace({
    directory: root,
    repositoryPath: root,
    kind: "folder",
    managed: false,
  });
  store.close();
  // Put the database back to how version 9 left it, before workspaces had a host.
  const legacy = new Database(path);
  legacy.exec(
    "ALTER TABLE task_workspaces DROP COLUMN host_id; DROP TABLE remote_workspaces; DROP TABLE hosts;",
  );
  legacy.pragma("user_version = 9");
  legacy.close();
  store = await SqliteTerminalSessionStore.open(path);
  try {
    assert.equal(store.workspace(workspace.id)?.hostId, "local");
    store.close();
    // Opening again must not repeat the migration or change the host.
    store = await SqliteTerminalSessionStore.open(path);
    assert.equal(store.workspace(workspace.id)?.hostId, "local");
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("chat agent order survives a version 11 database and later appends", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-chat-agents-"));
  const path = join(root, "state.sqlite");
  let store = await SqliteTerminalSessionStore.open(path);
  const chat = (directory: string) =>
    store.registerWorkspace({
      repositoryPath: root,
      directory: join(root, directory),
      kind: "folder",
      managed: false,
      chat: true,
    });
  const a = chat("a");
  const b = chat("b");
  store.appendChat(a.id, [{ kind: "agent", text: "one", agentId: "claude" }], "claude");
  store.appendChat(a.id, [{ kind: "agent", text: "two", agentId: "codex" }], "codex");
  store.appendChat(a.id, [{ kind: "agent", text: "three", agentId: "claude" }], "claude");
  store.appendChat(b.id, [{ kind: "agent", text: "only", agentId: "opencode" }], "opencode");
  store.close();
  // Put the database back to how version 11 left it, before the agent list was kept on append.
  const legacy = new Database(path);
  legacy.exec("DROP TABLE chat_event_agents;");
  legacy.pragma("user_version = 11");
  legacy.close();
  store = await SqliteTerminalSessionStore.open(path);
  const agents = () =>
    Object.fromEntries(store.chatSummaries().map((entry) => [entry.workspaceId, entry.agentIds]));
  try {
    assert.deepEqual(agents(), { [a.id]: ["codex", "claude"], [b.id]: ["opencode"] });
    // The selected agent goes last even when another agent wrote more recently.
    store.appendChat(a.id, [{ kind: "agent", text: "four", agentId: "codex" }], "claude");
    assert.deepEqual(agents()[a.id], ["codex", "claude"]);
    store.appendChat(a.id, [{ kind: "user", text: "five" }], "codex");
    assert.deepEqual(agents()[a.id], ["claude", "codex"]);
    store.deleteChat(b.id);
    store.appendChat(b.id, [{ kind: "agent", text: "again", agentId: "claude" }], "claude");
    assert.deepEqual(agents()[b.id], ["claude"]);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a new workspace is on the local host and stays there when registered again", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-terminal-store-"));
  const path = join(root, "sessions.sqlite");
  let store = await SqliteTerminalSessionStore.open(path);
  try {
    const input = {
      directory: root,
      repositoryPath: root,
      kind: "folder",
      managed: false,
    } as const;
    const first = store.registerWorkspace(input);
    assert.equal(first.hostId, "local");
    store.close();
    store = await SqliteTerminalSessionStore.open(path);
    assert.equal(store.registerWorkspace(input).id, first.id);
    assert.equal(store.workspace(first.id)?.hostId, "local");
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a version 10 database gains the local host once, and no other host", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-terminal-store-"));
  const path = join(root, "sessions.sqlite");
  let store = await SqliteTerminalSessionStore.open(path);
  store.close();
  // Put the database back to how version 10 left it, before the hosts table existed.
  const legacy = new Database(path);
  legacy.exec("DROP TABLE IF EXISTS remote_workspaces; DROP TABLE IF EXISTS hosts;");
  legacy.pragma("user_version = 10");
  legacy.close();
  store = await SqliteTerminalSessionStore.open(path);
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

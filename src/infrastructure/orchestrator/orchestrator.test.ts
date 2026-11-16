import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AcpChats } from "../acp/acp-chats.js";
import { SqliteTerminalSessionStore } from "../persistence/sqlite-terminal-session-store.js";
import { Orchestrator } from "./orchestrator.js";

const fixture = {
  command: process.execPath,
  args: [fileURLToPath(new URL("../acp/fixture-agent.js", import.meta.url))],
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function setup(maxChildren?: number) {
  const dir = await mkdtemp(join(tmpdir(), "kairo-orchestrator-"));
  const store = await SqliteTerminalSessionStore.open(join(dir, "kairo.sqlite"));
  const makeChat = (name: string, parentChatId?: string) => {
    const directory = join(dir, name);
    mkdirSync(directory, { recursive: true });
    return store.registerWorkspace({
      repositoryPath: dir,
      directory,
      kind: "folder",
      managed: false,
      chat: true,
      name,
      parentChatId,
    });
  };
  let children = 0;
  /** What createChild was asked for, and the folders it handed out as "worktrees". */
  const created: { isolation?: string; directory: string }[] = [];
  const orchestrator: Orchestrator = new Orchestrator({
    store,
    chats: () => chats,
    createChild: (parent, title, isolation) => {
      const child = makeChat(`child-${++children}-${title.slice(0, 8)}`, parent.id);
      // A "worktree" is a folder of its own; anything else works in the parent's folder.
      const directory = isolation === "worktree" ? child.directory : parent.directory;
      created.push({ isolation, directory });
      return { id: child.id, directory };
    },
    agents: async () => [
      { id: "fixture", name: "Fixture", installed: true },
      { id: "missing", name: "Missing", installed: false },
    ],
    changed: () => {},
    maxChildren,
    enabled: true,
  });
  const chats: AcpChats = new AcpChats({
    append: (id, events, agentId) => store.appendChat(id, events, agentId),
    loadState: (id) => store.chatAgentState(id),
    changed: (id) => orchestrator.onChange(id),
    command: (agentId) => (agentId === "fixture" || agentId === "missing" ? fixture : undefined),
    tools: {
      open: (id) => orchestrator.open(id),
      close: (id) => orchestrator.closeSession(id),
    },
    finished: (id, outcome) => orchestrator.finished(id, outcome),
  });
  const parent = makeChat("parent");
  store.appendChat(parent.id, [], "fixture");
  const [server] = await orchestrator.open(parent.id);
  const rpc = (name: string, args: Record<string, unknown>, token?: string) =>
    fetch(server!.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token === undefined ? server!.headers : { Authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
  /** Calls a tool as the orchestrator's agent would and returns what it got back. */
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const body = (await (await rpc(name, args)).json()) as {
      result: { isError?: boolean; content: { text: string }[] };
    };
    const text = body.result.content[0]!.text;
    return body.result.isError ? { error: text } : (JSON.parse(text) as Record<string, any>);
  };
  const done = async () => {
    chats.close();
    orchestrator.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  };
  return {
    store,
    chats,
    orchestrator,
    parent,
    server: server!,
    rpc,
    call,
    makeChat,
    created,
    done,
  };
}

test("the tool server refuses calls without a valid token", async () => {
  const { rpc, orchestrator, parent, done } = await setup();
  try {
    assert.equal((await rpc("orchestrator_capabilities", {}, "wrong")).status, 401);
    assert.equal((await rpc("orchestrator_capabilities", {}, "")).status, 401);
    assert.equal((await rpc("orchestrator_capabilities", {})).status, 200);
    // Ending the agent's session ends its token.
    orchestrator.closeSession(parent.id);
    assert.equal((await rpc("orchestrator_capabilities", {})).status, 401);
  } finally {
    await done();
  }
});

test("a child chat gets no tools, so delegation does not nest", async () => {
  const { orchestrator, makeChat, parent, done } = await setup();
  try {
    assert.deepEqual(await orchestrator.open(makeChat("kid", parent.id).id), []);
  } finally {
    await done();
  }
});

test("the agent is given the tool server, and a child is not", async () => {
  const { chats, store, parent, done } = await setup();
  try {
    await chats.send(parent.id, "/", "fixture", "tools?");
    while (chats.live(parent.id)) await sleep(10);
    assert.match(store.chatThread(parent.id).events.at(-1)!.text, /Tools: kairo/);
  } finally {
    await done();
  }
});

test("an agent delegates through the tool server it was given, end to end", async () => {
  const { chats, store, parent, done } = await setup();
  try {
    await chats.send(
      parent.id,
      "/",
      "fixture",
      'call delegate_task {"task":"count to three","mode":"wait","title":"Counting"}',
    );
    while (chats.live(parent.id)) await sleep(10);
    const reply = store
      .chatThread(parent.id)
      .events.filter((e) => e.kind === "agent")
      .at(-1)!;
    const result = JSON.parse(reply.text) as { status: string; summary: string };
    assert.equal(result.status, "completed");
    assert.match(result.summary, /count to three/);
    assert.equal(store.tasksOf(parent.id)[0]!.title, "Counting");
  } finally {
    await done();
  }
});

test("delegate_task in wait mode returns the child's result", async () => {
  const { call, store, parent, done } = await setup();
  try {
    const result = await call("delegate_task", {
      task: "say hello",
      role: "research",
      mode: "wait",
      title: "Greeting",
    });
    assert.equal(result.status, "completed");
    assert.equal(result.waitTimedOut, false);
    assert.match(result.summary, /You said: You are acting as a research agent/);
    assert.match(result.summary, /say hello/);
    const [task] = store.tasksOf(parent.id);
    assert.equal(task!.status, "completed");
    assert.equal(store.workspace(task!.childChatId)?.parentChatId, parent.id);
    // The child saw the task, not the parent's conversation.
    assert.equal(store.chatThread(task!.childChatId).events[0]!.text.includes("say hello"), true);
    // The parent's thread records that it finished.
    assert.match(store.chatThread(parent.id).events.at(-1)!.text, /Task "Greeting" completed/);
  } finally {
    await done();
  }
});

test("a delegated task can pick the child's model", async () => {
  const { call, done } = await setup();
  try {
    const result = await call("delegate_task", {
      task: "which model",
      model: "smart",
      mode: "wait",
    });
    assert.equal(result.summary, "Model: smart");
    // Without a choice the agent's own default applies.
    const plain = await call("delegate_task", { task: "which model", mode: "wait" });
    assert.equal(plain.summary, "Model: fast");
  } finally {
    await done();
  }
});

test("async delegation returns at once and task_status waits for the end", async () => {
  const { call, done } = await setup();
  try {
    const started = await call("delegate_task", { task: "slow thing" });
    assert.ok(["queued", "running"].includes(started.status));
    assert.equal(started.waitTimedOut, undefined);
    const finished = await call("task_status", { taskId: started.taskId, wait: true });
    assert.equal(finished.status, "completed");
    assert.match(finished.summary, /Slow done/);
  } finally {
    await done();
  }
});

test("a wait that times out leaves the task running", async () => {
  const { call, done } = await setup();
  try {
    const result = await call("delegate_task", { task: "slow", mode: "wait", timeoutMs: 100 });
    assert.equal(result.waitTimedOut, true);
    assert.equal(result.status, "running");
    const finished = await call("task_status", { taskId: result.taskId, wait: true });
    assert.equal(finished.status, "completed");
  } finally {
    await done();
  }
});

test("the same clientRequestId returns the same task instead of a second", async () => {
  const { call, store, parent, done } = await setup();
  try {
    const first = await call("delegate_task", { task: "slow", clientRequestId: "k1" });
    const again = await call("delegate_task", { task: "slow", clientRequestId: "k1" });
    assert.equal(again.taskId, first.taskId);
    assert.equal(store.tasksOf(parent.id).length, 1);
    await call("task_cancel", { taskId: first.taskId });
  } finally {
    await done();
  }
});

test("a wait ends when the child needs the user, and the answer lets it finish", async () => {
  const { call, chats, orchestrator, parent, done } = await setup();
  try {
    const result = await call("delegate_task", { task: "ask please", mode: "wait" });
    assert.equal(result.status, "waiting");
    assert.equal(result.hasPendingApproval, true);
    assert.equal(result.waitTimedOut, false);
    const [task] = orchestrator.tasksFor(parent.id);
    assert.equal(task!.pending?.title, "Write notes.txt");
    chats.answer(task!.childChatId, task!.pending!.id, "allow");
    const finished = await call("task_status", { taskId: result.taskId, wait: true });
    assert.equal(finished.status, "completed");
    assert.equal(finished.hasPendingApproval, false);
    assert.match(finished.summary, /Done\./);
  } finally {
    await done();
  }
});

test("tasks beyond the limit queue and start as others finish", async () => {
  const { call, done } = await setup(1);
  try {
    const first = await call("delegate_task", { task: "slow one" });
    const second = await call("delegate_task", { task: "second" });
    assert.equal(first.status, "running");
    assert.equal(second.status, "queued");
    const finished = await call("task_status", { taskId: second.taskId, wait: true });
    assert.equal(finished.status, "completed");
    assert.equal((await call("task_status", { taskId: first.taskId })).status, "completed");
  } finally {
    await done();
  }
});

test("task_cancel stops a running task and drops a queued one", async () => {
  const { call, done } = await setup(1);
  try {
    const running = await call("delegate_task", { task: "slow" });
    const queued = await call("delegate_task", { task: "later" });
    assert.equal((await call("task_cancel", { taskId: queued.taskId })).status, "cancelled");
    await call("task_cancel", { taskId: running.taskId });
    const ended = await call("task_status", { taskId: running.taskId, wait: true });
    assert.equal(ended.status, "cancelled");
  } finally {
    await done();
  }
});

test("a task in another chat cannot be read", async () => {
  const { call, store, makeChat, parent, done } = await setup();
  try {
    const other = makeChat("other");
    const child = makeChat("kid", other.id);
    const task = store.createTask({
      id: "t-x",
      parentChatId: other.id,
      childChatId: child.id,
      title: "Not yours",
      status: "running",
      workDirectory: other.directory,
    });
    assert.ok(parent.id !== other.id);
    assert.match((await call("task_status", { taskId: task.id })).error, /No such task/);
  } finally {
    await done();
  }
});

test("delegation rejects an unavailable agent and bad input with sentences", async () => {
  const { call, done } = await setup();
  try {
    assert.match(
      (await call("delegate_task", { task: "x", agent: "missing" })).error,
      /not available/,
    );
    assert.match(
      (await call("delegate_task", { task: "x", agent: "nope" })).error,
      /not available/,
    );
    assert.match((await call("delegate_task", { task: "" })).error, /task is required/);
    assert.match((await call("delegate_task", { task: "x", role: "boss" })).error, /role must be/);
    assert.match(
      (await call("delegate_task", { task: "x", permissions: "yolo" })).error,
      /permissions must be/,
    );
  } finally {
    await done();
  }
});

test("orchestrator_capabilities lists the agents that can take tasks", async () => {
  const { call, done } = await setup();
  try {
    const result = await call("orchestrator_capabilities");
    assert.deepEqual(result.agents, [
      { id: "fixture", name: "Fixture", available: true },
      { id: "missing", name: "Missing", available: false },
    ]);
    assert.equal(result.defaultAgent, "fixture");
    assert.equal(result.maxConcurrentChildren, 4);
  } finally {
    await done();
  }
});

test("ask_user waits for the user's answer", async () => {
  const { call, chats, parent, done } = await setup();
  try {
    const asked = call("ask_user", { question: "Which colour?", options: ["red", "blue"] });
    while (!chats.asking(parent.id)) await sleep(10);
    assert.equal(chats.live(parent.id), undefined, "not busy: only the question is pending");
    chats.answerQuestion(parent.id, "blue");
    assert.deepEqual(await asked, { answer: "blue" });
    assert.equal(chats.asking(parent.id), false);
  } finally {
    await done();
  }
});

test("tasks still unfinished when the app restarts are marked interrupted", async () => {
  const { store, parent, makeChat, done } = await setup();
  try {
    const child = makeChat("kid", parent.id);
    store.createTask({
      id: "t-old",
      parentChatId: parent.id,
      childChatId: child.id,
      title: "Old",
      status: "running",
      workDirectory: parent.directory,
    });
    store.interruptTasks();
    assert.equal(store.task("t-old")?.status, "interrupted");
  } finally {
    await done();
  }
});

test("a task can ask for its own worktree, and its agent works there", async () => {
  const { call, created, parent, done } = await setup();
  try {
    const own = await call("delegate_task", { task: "cwd?", isolation: "worktree", mode: "wait" });
    const shared = await call("delegate_task", { task: "cwd?", mode: "wait" });
    assert.deepEqual(
      created.map((item) => item.isolation),
      ["worktree", undefined],
    );
    assert.ok(created[0]!.directory !== parent.directory);
    assert.ok(own.summary.endsWith(created[0]!.directory.split("/").at(-1)));
    assert.ok(shared.summary.endsWith(parent.directory.split("/").at(-1)));
    assert.match(
      (await call("delegate_task", { task: "x", isolation: "elsewhere" })).error,
      /isolation must be/,
    );
  } finally {
    await done();
  }
});

test("a chat in a project workspace can delegate too, not only chats on this computer", async () => {
  const { store, orchestrator, makeChat, done } = await setup();
  try {
    const project = store.registerWorkspace({
      repositoryPath: "/project",
      directory: "/project",
      kind: "folder",
      managed: false,
      chat: false,
    });
    assert.equal((await orchestrator.open(project.id)).length, 1);
    // A task's own chat, wherever it lives, never gets the tools.
    assert.deepEqual(await orchestrator.open(makeChat("kid", project.id).id), []);
  } finally {
    await done();
  }
});

test("agents are given no tool server unless it is switched on", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kairo-orchestrator-off-"));
  const store = await SqliteTerminalSessionStore.open(join(dir, "kairo.sqlite"));
  try {
    mkdirSync(join(dir, "chat"));
    const chat = store.registerWorkspace({
      repositoryPath: dir,
      directory: join(dir, "chat"),
      kind: "folder",
      managed: false,
      chat: true,
    });
    const make = (enabled?: boolean) =>
      new Orchestrator({
        store,
        chats: () => {
          throw new Error("not used");
        },
        createChild: () => ({ id: "x", directory: dir }),
        agents: async () => [],
        changed: () => {},
        enabled,
      });
    const off = make();
    assert.deepEqual(await off.open(chat.id), []);
    off.close();
    const on = make(true);
    assert.equal((await on.open(chat.id)).length, 1);
    on.close();
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

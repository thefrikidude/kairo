import {
  NativeSessionReader,
  type NativeSessionRecord,
} from "../../../infrastructure/agents/native-session-reader.js";
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, rm, readFile, realpath, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTerminalDesktopRuntime } from "./terminal-runtime.js";
import { SqliteTerminalSessionStore } from "../../../infrastructure/persistence/sqlite-terminal-session-store.js";
import { GitWorkspaces } from "../../../infrastructure/repository/git-workspaces.js";
import { terminalAgentCatalog } from "../../../infrastructure/agents/terminal-agent-catalog.js";
import { terminalProcesses } from "../../../infrastructure/terminal/terminal-processes.js";
import type { TerminalLaunch, NativeAgentSession } from "../../../domain/terminal-agent.js";
import type {
  ProjectPreferences,
  TerminalDesktopBootstrap,
  TerminalSession,
  TerminalSnapshot,
  WorkspaceDetails,
  WorkspaceReview,
  WorkspaceSelection,
} from "../shared/terminal-api.js";

const run = promisify(execFile);
async function until(predicate: () => boolean | Promise<boolean>) {
  const end = Date.now() + 5000;
  while (!(await predicate())) {
    if (Date.now() > end) throw new Error("Timed out waiting for agent fixture.");
    await new Promise((done) => setTimeout(done, 20));
  }
}

type Request = (method: string, ...args: unknown[]) => Promise<unknown>;

/** Starts a chat with an agent tab, as the New chat dialog does, and waits for its terminal. */
async function startChat(
  request: Request,
  agentId: string,
  project: string,
  selection: WorkspaceSelection,
) {
  const bootstrap = async () => (await request("bootstrap")) as TerminalDesktopBootstrap;
  const known = new Set((await bootstrap()).sessions.map((session) => session.id));
  await request("workspace:create", { project, name: "Chat", selection, agentId });
  let state!: TerminalDesktopBootstrap;
  let session: TerminalSession | undefined;
  await until(async () => {
    state = await bootstrap();
    session = state.sessions.find((item) => !known.has(item.id));
    return !!session && state.terminals.some((terminal) => terminal.sessionId === session!.id);
  });
  return { state, session: session! };
}

test("terminal desktop owns independent workspaces, live navigation, Git review and exact persisted resume", async () => {
  // Real path: a worktree is matched to its preparation by the folder Git reports.
  const root = await realpath(await mkdtemp(join(tmpdir(), "kairo-terminal-runtime-")));
  const repo = join(root, "repo");
  await mkdir(repo);
  await run("git", ["init", "-b", "main", repo]);
  await writeFile(join(repo, "README.md"), "Fixture repository\n");
  await run("git", ["-C", repo, "add", "."]);
  await run("git", [
    "-C",
    repo,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "-m",
    "Initial",
  ]);
  const database = join(root, "sessions.sqlite");
  const launches: { id: string; native?: NativeAgentSession }[] = [];
  const fixture = `console.log('AGENT_READY');require('node:readline').createInterface({input:process.stdin}).on('line',line=>{try{const v=JSON.parse(line);require('node:fs').writeFileSync(v.file,v.content);console.log('FILE_SAVED')}catch{}});setInterval(()=>{},1000)`;
  const agents = {
    async refresh() {
      return terminalAgentCatalog.map((agent) => ({
        ...agent,
        installed: agent.id === "codex",
        resumable: agent.id === "codex",
      }));
    },
    async launch(
      _agentId: string,
      id: string,
      native?: NativeAgentSession,
    ): Promise<TerminalLaunch> {
      launches.push({ id, native });
      return {
        executable: process.execPath,
        args: ["-e", fixture],
        title: "Fixture agent",
        sessionId: id,
      };
    },
  };
  let runtime = await createTerminalDesktopRuntime(() => {}, {
    store: await SqliteTerminalSessionStore.open(database),
    agents,
    worktrees: new GitWorkspaces(join(root, "worktrees")),
  });
  let requestId = 0;
  const request = (method: string, ...args: unknown[]) =>
    runtime.dispatch({ id: ++requestId, method, args });
  let owned: number[] = [];
  try {
    await runtime.ready;
    let state = (await request("workspace:open", repo)) as TerminalDesktopBootstrap;
    assert.equal(state.sessions.length, 0); // Opening a repository does not invent a chat.
    // Adding a project only lists it; no chat exists until one is started inside it.
    assert.deepEqual(state.projects, [await realpath(repo)]);
    assert.equal(state.workspaces.length, 0);
    const first = await startChat(request, "codex", repo, { kind: "folder" });
    state = first.state;
    const primary = first.session;
    const primaryPty = state.terminals.find((terminal) => terminal.sessionId === primary.id)!;
    owned.push(primaryPty.pid);
    await until(async () =>
      ((await request("terminal:attach", primaryPty.id)) as TerminalSnapshot).buffer.includes(
        "AGENT_READY\r\n",
      ),
    );
    // Another agent tab in the same chat shares its folder.
    state = (await request(
      "session:new",
      "codex",
      primary.workspaceId,
    )) as TerminalDesktopBootstrap;
    const shared = state.sessions.find((session) => session.id === state.activeSessionId)!;
    const sharedPty = state.terminals.find((terminal) => terminal.sessionId === shared.id)!;
    owned.push(sharedPty.pid);
    assert.equal(shared.workspaceId, primary.workspaceId);
    assert.notEqual(sharedPty.pid, primaryPty.pid);
    await request("session:archive", shared.id);
    const worktree = await startChat(request, "codex", repo, {
      kind: "worktree",
      branch: "task-a",
    });
    state = worktree.state;
    const isolated = worktree.session;
    const isolatedPty = state.terminals.find((terminal) => terminal.sessionId === isolated.id)!;
    owned.push(isolatedPty.pid);
    const directory = state.workspaces.find(
      (workspace) => workspace.id === isolated.workspaceId,
    )!.directory;
    assert.notEqual(primary.workspaceId, isolated.workspaceId);
    await request(
      "terminal:write",
      isolatedPty.id,
      JSON.stringify({ file: "proof.txt", content: "isolated\n" }) + "\r",
    );
    await until(async () =>
      ((await request("terminal:attach", isolatedPty.id)) as TerminalSnapshot).buffer.includes(
        "FILE_SAVED\r\n",
      ),
    );
    assert.equal(await readFile(join(directory, "proof.txt"), "utf8"), "isolated\n");
    await assert.rejects(readFile(join(repo, "proof.txt")), /ENOENT/);
    state = (await request("session:open", primary.id)) as TerminalDesktopBootstrap;
    assert.equal(state.terminals.filter((terminal) => terminal.state === "running").length, 2);
    assert.equal(
      state.terminals.find((terminal) => terminal.sessionId === isolated.id)!.id,
      isolatedPty.id,
    );
    const review = (await request("workspace:review", isolated.id, "task")) as WorkspaceReview;
    assert.deepEqual(
      review.changes.map((change) => change.path),
      ["proof.txt"],
    );
    assert.match(
      ((await request("workspace:diff", isolated.id, "proof.txt", "task")) as { diff: string })
        .diff,
      /isolated/,
    );
    state = (await request("session:archive", isolated.id)) as TerminalDesktopBootstrap;
    assert.ok(state.archivedSessions.some((session) => session.id === isolated.id));
    assert.ok(!state.terminals.some((terminal) => terminal.sessionId === isolated.id));
    assert.ok(state.terminals.some((terminal) => terminal.sessionId === primary.id));
    await assert.rejects(request("worktrees:remove", isolated.workspaceId), /contains staged/);
    await rm(join(directory, "proof.txt"));
    state = (await request("worktrees:remove", isolated.workspaceId)) as TerminalDesktopBootstrap;
    assert.ok(
      state.workspaces.find((workspace) => workspace.id === isolated.workspaceId)!.removedAt,
    );
    await assert.rejects(request("session:restore", isolated.id), /unavailable/);
    await request("session:stop", primary.id);
    await request("session:native", primary.id, { id: "native-exact-session" });
    await request("session:rename", primary.id, "Persistent terminal");
    await runtime.close();
    assert.ok(
      !(await terminalProcesses()).some(
        (process) => owned.includes(process.pid) && !process.zombie,
      ),
    );
    runtime = await createTerminalDesktopRuntime(() => {}, {
      store: await SqliteTerminalSessionStore.open(database),
      agents,
      worktrees: new GitWorkspaces(join(root, "worktrees")),
    });
    await runtime.ready;
    state = (await request("bootstrap")) as TerminalDesktopBootstrap;
    assert.equal(state.activeSessionId, primary.id);
    assert.equal(
      state.sessions.find((session) => session.id === primary.id)!.title,
      "Persistent terminal",
    );
    assert.equal(launches.at(-1)!.native!.id, "native-exact-session");
    owned.push(state.terminals[0].pid);
    await runtime.close();
    await assert.rejects(request("bootstrap"), /shutting down/);
    assert.ok(
      !(await terminalProcesses()).some(
        (process) => owned.includes(process.pid) && !process.zombie,
      ),
    );
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("missing resume identity invokes a native picker or requires an explicit fresh start", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-resume-policy-"));
  const launches: { agent: string; native?: NativeAgentSession; picker: boolean }[] = [];
  class EmptyReader extends NativeSessionReader {
    override supports() {
      return false;
    }
  }
  const agents = {
    async refresh() {
      return terminalAgentCatalog.map((agent) => ({
        ...agent,
        installed: true,
        resumable: ["codex", "opencode"].includes(agent.id),
      }));
    },
    async launch(
      agent: string,
      id: string,
      native?: NativeAgentSession,
      picker = false,
    ): Promise<TerminalLaunch> {
      launches.push({ agent, native, picker });
      return {
        executable: process.execPath,
        args: ["-e", "setInterval(()=>{},1000)"],
        title: agent,
        sessionId: id,
      };
    },
  };
  const runtime = await createTerminalDesktopRuntime(() => {}, {
    store: await SqliteTerminalSessionStore.open(join(root, "state.sqlite")),
    agents,
    nativeReader: new EmptyReader(root),
  });
  let seq = 0;
  const request = (method: string, ...args: unknown[]) =>
    runtime.dispatch({ id: ++seq, method, args });
  try {
    await runtime.ready;
    const started = await startChat(request, "opencode", root, { kind: "folder" });
    const chatId = started.session.workspaceId;
    const open = started.session.id;
    assert.ok(started.session.lastStartedAt);
    await request("session:stop", open);
    const count = launches.length;
    await assert.rejects(request("session:start", open), /native session ID is missing/);
    assert.equal(launches.length, count);
    await request("session:start", open, "fresh");
    assert.equal(launches.length, count + 1);
    await request("session:stop", open);
    let state = (await request("session:new", "codex", chatId)) as TerminalDesktopBootstrap;
    const codex = state.activeSessionId!;
    await request("session:stop", codex);
    await request("session:start", codex);
    assert.equal(launches.at(-1)!.picker, true);
    assert.equal(launches.at(-1)!.native, undefined);
    await request("session:stop", codex);
    state = (await request("session:new", "aider", chatId)) as TerminalDesktopBootstrap;
    const aider = state.activeSessionId!;
    await request("session:stop", aider);
    state = (await request("session:start", aider)) as TerminalDesktopBootstrap;
    assert.match(state.sessionNotices[aider], /fresh conversation each time/);
    assert.equal(launches.at(-1)!.picker, false);
    const child = join(root, "child");
    await mkdir(child);
    state = (await startChat(request, "codex", child, { kind: "folder" })).state;
    const canonicalChild = await realpath(child);
    assert.ok(state.terminals.some((terminal) => terminal.directory === canonicalChild));
    assert.ok(state.terminals.some((terminal) => terminal.sessionId === aider));
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("automatic native identity is persisted and ambiguous candidates cannot silently replace it", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-native-binding-"));
  class Reader extends NativeSessionReader {
    records: NativeSessionRecord[] = [];
    override supports() {
      return true;
    }
    override async list() {
      return this.records;
    }
  }
  const reader = new Reader(root),
    events: string[] = [];
  const agents = {
    async refresh() {
      return terminalAgentCatalog.map((agent) => ({ ...agent, installed: true, resumable: true }));
    },
    async launch(_agent: string, id: string): Promise<TerminalLaunch> {
      return {
        executable: process.execPath,
        args: ["-e", "setInterval(()=>{},1000)"],
        title: "Codex",
        sessionId: id,
      };
    },
  };
  const runtime = await createTerminalDesktopRuntime((event) => events.push(event), {
    store: await SqliteTerminalSessionStore.open(join(root, "state.sqlite")),
    agents,
    nativeReader: reader,
  });
  let seq = 0;
  const request = (method: string, ...args: unknown[]) =>
    runtime.dispatch({ id: ++seq, method, args });
  try {
    await runtime.ready;
    const id = (await startChat(request, "codex", root, { kind: "folder" })).session.id;
    let state: TerminalDesktopBootstrap;
    reader.records = [{ id: "native-own", createdAt: Date.now(), updatedAt: Date.now() }];
    await until(
      async () =>
        !!((await request("bootstrap")) as TerminalDesktopBootstrap).sessions[0].nativeSession,
    );
    state = (await request("bootstrap")) as TerminalDesktopBootstrap;
    assert.equal(state.sessions[0].nativeSession!.id, "native-own");
    assert.ok(events.includes("sessions:changed"));
    reader.records.push(
      { id: "ambiguous-a", createdAt: Date.now(), updatedAt: Date.now() },
      { id: "ambiguous-b", createdAt: Date.now(), updatedAt: Date.now() },
    );
    await until(
      async () =>
        !((await request("bootstrap")) as TerminalDesktopBootstrap).sessions[0].nativeSession,
    );
    state = (await request("bootstrap")) as TerminalDesktopBootstrap;
    assert.match(state.sessionNotices[id], /More than one native conversation/);
    await request("session:stop", id);
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("workspace archive drains agent and shell terminals, preserves session flags and restores without launching all tabs", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "kairo-workspace-runtime-")));
  const store = await SqliteTerminalSessionStore.open(join(root, "state.sqlite"));
  const target = store.addChat({
    directory: root,
    projectPath: root,
    kind: "folder",
    managed: false,
  });
  const current = store.create(target.id, "codex");
  store.setNativeSession(current.id, { id: "native-proof" });
  const archived = store.create(target.id, "codex");
  store.archive(archived.id);
  const runtime = await createTerminalDesktopRuntime(() => {}, {
    store,
    agents: {
      async refresh() {
        return [
          {
            ...terminalAgentCatalog.find((a) => a.id === "codex")!,
            installed: true,
            resumable: true,
          },
        ];
      },
      async launch(_agent, id) {
        return {
          executable: process.execPath,
          args: ["-e", "setInterval(()=>{},1000)"],
          title: "Fixture",
          sessionId: id,
        };
      },
    },
  });
  let counter = 0;
  const request = (method: string, ...args: unknown[]) =>
    runtime.dispatch({ id: ++counter, method, args });
  try {
    await runtime.ready;
    await request("session:open", current.id);
    const shell = (await request("terminal:create", target.id)) as { id: string; pid: number };
    await request("workspace:tab", target.id, `terminal:${shell.id}`);
    await request("workspace:rename", target.id, "New name");
    await request("workspace:pin", target.id, true);
    await request("workspace:archive", target.id);
    let snapshot = (await request("bootstrap")) as TerminalDesktopBootstrap;
    assert.equal(snapshot.terminals.length, 0);
    assert.equal(snapshot.activeWorkspaceId, undefined);
    assert.equal(
      snapshot.sessions.find((s) => s.id === current.id)?.nativeSession?.id,
      "native-proof",
    );
    assert.ok(snapshot.archivedSessions.find((s) => s.id === archived.id));
    assert.equal(snapshot.workspaces[0].name, "New name");
    assert.equal(snapshot.workspaces[0].pinned, true);
    assert.ok(snapshot.workspaces[0].archivedAt);
    const reopened = (await request("workspace:open", root)) as TerminalDesktopBootstrap;
    assert.ok(reopened.projects.includes(root));
    assert.equal(reopened.activeSessionId, undefined);
    assert.deepEqual(await request("worktrees:list", root), []);
    await assert.rejects(request("session:open", current.id), /Restore/);
    await assert.rejects(request("terminal:create", target.id), /Restore/);
    await request("workspace:restore", target.id);
    snapshot = (await request("workspace:select", target.id)) as TerminalDesktopBootstrap;
    assert.equal(snapshot.terminals.length, 0);
    assert.ok(snapshot.archivedSessions.find((s) => s.id === archived.id));
    await assert.rejects(request("workspace:tab", target.id, "terminal:foreign"), /belonging/);
    assert.throws(() => process.kill(shell.pid, 0), { code: "ESRCH" });
    const foreign = store.addChat({
      directory: join(root, "foreign"),
      projectPath: root,
      kind: "folder",
      managed: false,
    });
    const foreignSession = store.create(foreign.id, "codex");
    store.updateWorkspace(foreign.id, { archivedAt: Date.now() });
    store.updateWorkspace(target.id, { lastTab: `session:${foreignSession.id}` });
    const selected = (await request("workspace:select", target.id)) as TerminalDesktopBootstrap;
    assert.equal(selected.activeWorkspaceId, target.id);
    assert.equal(selected.activeSessionId, undefined);
    const external = join(root, "external-folder");
    await mkdir(external);
    const externalId = store.addChat({
      directory: external,
      projectPath: external,
      kind: "folder",
      managed: false,
    }).id;
    await rm(external, { recursive: true });
    const missing = (await request("workspace:refresh", externalId)) as TerminalDesktopBootstrap;
    assert.equal(missing.workspaces.find((w) => w.id === externalId)?.unavailable, true);
    await mkdir(external);
    const restored = (await request("workspace:refresh", externalId)) as TerminalDesktopBootstrap;
    assert.equal(restored.workspaces.find((w) => w.id === externalId)?.unavailable, false);
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("navigation bootstrap omits archived history and preparation bodies while detail requests preserve them", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-navigation-details-"));
  const store = await SqliteTerminalSessionStore.open(join(root, "sessions.sqlite"));
  const workspace = store.addChat({
    projectPath: root,
    directory: root,
    kind: "folder",
    managed: false,
  });
  const session = store.create(workspace.id, "codex");
  store.archive(session.id);
  store.saveOperation({
    id: "preparation",
    repositoryPath: root,
    directory: root,
    name: "Fixture",
    phase: "failed",
    preferences: { repositoryPath: root, setupScript: "fixture", copyPaths: [".env"] },
    copiedPaths: [".env"],
    output: "setup output",
    createdAt: 1,
  });
  const runtime = await createTerminalDesktopRuntime(() => {}, {
    store,
    agents: {
      async refresh() {
        return [];
      },
      async launch() {
        throw new Error("No agent should launch.");
      },
    },
  });
  const request = (method: string, ...args: unknown[]) => runtime.dispatch({ id: 1, method, args });
  try {
    const navigation = (await request("bootstrap", true)) as TerminalDesktopBootstrap;
    assert.deepEqual(navigation.archivedSessions, []);
    assert.equal("output" in navigation.operations[0], false);
    assert.equal("preferences" in navigation.operations[0], false);
    assert.equal(((await request("sessions:archived")) as { id: string }[])[0].id, session.id);
    assert.equal(
      ((await request("workspace:operation", "preparation")) as { output: string }).output,
      "setup output",
    );
    const complete = (await request("bootstrap")) as TerminalDesktopBootstrap;
    assert.equal(complete.archivedSessions[0].id, session.id);
    await assert.rejects(request("workspace:operation", "missing"), /not found/i);
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a chat whose reply was cut off by the backend stopping says so when the backend starts again", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-interrupted-"));
  const database = join(root, "state.sqlite");
  const store = await SqliteTerminalSessionStore.open(database);
  const directory = join(root, "chat");
  await mkdir(directory);
  const chat = store.addChat({
    directory,
    kind: "folder",
    managed: false,
    name: "chat",
  });
  store.appendChat(chat.id, [{ kind: "user", text: "count to forty" }], "claude");
  const runtime = await createTerminalDesktopRuntime(() => {}, {
    store,
    agents: { refresh: async () => [], launch: async () => ({}) as never },
    worktrees: new GitWorkspaces(join(root, "worktrees")),
  });
  try {
    await runtime.ready;
    const read = async () =>
      (await runtime.dispatch({ id: 1, method: "chat:thread", args: [chat.id] })) as {
        events: { kind: string; text: string }[];
      };
    const notices = (await read()).events.filter((event) => event.kind === "notice");
    assert.equal(notices.length, 1);
    assert.match(notices[0]!.text, /reply was cut off/);
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("chats share a folder, and it is removed only with the last chat that uses it", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "kairo-shared-folder-")));
  const project = join(root, "project");
  await mkdir(project);
  const store = await SqliteTerminalSessionStore.open(join(root, "state.sqlite"));
  const agents = {
    async refresh() {
      return terminalAgentCatalog.map((agent) => ({
        ...agent,
        installed: false,
        resumable: false,
      }));
    },
    async launch(): Promise<TerminalLaunch> {
      throw new Error("No agent runs in this test.");
    },
  };
  const runtime = await createTerminalDesktopRuntime(() => {}, { store, agents });
  let seq = 0;
  const request = (method: string, ...args: unknown[]) =>
    runtime.dispatch({ id: ++seq, method, args });
  const exists = (path: string) =>
    access(path).then(
      () => true,
      () => false,
    );
  try {
    await runtime.ready;
    // Two chats in one project folder: the folder is the user's and is never deleted.
    await request("workspace:open", project);
    for (const name of ["One", "Two"])
      await request("workspace:create", { project, name, selection: { kind: "folder" } });
    let state = (await request("bootstrap")) as TerminalDesktopBootstrap;
    const inProject = state.workspaces.filter((chat) => chat.projectPath === project);
    assert.deepEqual(
      inProject.map((chat) => [chat.name, chat.directory]),
      [
        ["Two", project],
        ["One", project],
      ],
    );
    for (const chat of inProject) await request("workspace:delete", chat.id);
    assert.equal(await exists(project), true);
    // A private chat folder shared by a second chat stays until both are deleted.
    state = (await request("chat:create")) as TerminalDesktopBootstrap;
    const first = state.workspaces.find((chat) => chat.id === state.activeWorkspaceId)!;
    assert.equal(first.projectPath, undefined);
    const second = store.addChat({ directory: first.directory, kind: "folder", managed: false });
    await request("workspace:delete", first.id);
    assert.equal(await exists(first.directory), true);
    await request("workspace:delete", second.id);
    assert.equal(await exists(first.directory), false);
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("chat details, project scripts, folder cursor path, and branch switching guard", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "kairo-details-panel-")));
  const repo = join(root, "repo");
  const plain = join(root, "plain");
  await mkdir(repo);
  await mkdir(plain);
  await run("git", ["init", "-b", "main"], { cwd: repo });
  await run("git", ["config", "user.name", "Test"], { cwd: repo });
  await run("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  await writeFile(join(repo, "hello.txt"), "one\n");
  await run("git", ["add", "hello.txt"], { cwd: repo });
  await run("git", ["commit", "-m", "initial"], { cwd: repo });
  await writeFile(join(repo, "hello.txt"), "one\ntwo\n");

  const store = await SqliteTerminalSessionStore.open(join(root, "state.sqlite"));
  let siblingWorking = false;
  const fakeChats = {
    status: (id: string) =>
      siblingWorking && id === secondId
        ? { state: "working" as const, since: Date.now() }
        : undefined,
    busyCount: () => (siblingWorking ? 1 : 0),
    closeChat: () => {},
    close: async () => {},
  };
  let secondId = "";
  const agents = {
    async refresh() {
      return terminalAgentCatalog.map((agent) => ({
        ...agent,
        installed: false,
        resumable: false,
      }));
    },
    async launch(): Promise<TerminalLaunch> {
      throw new Error("No agent runs in this test.");
    },
  };
  const runtime = await createTerminalDesktopRuntime(() => {}, {
    store,
    agents,
    chats: fakeChats as never,
    worktrees: new GitWorkspaces(join(root, "worktrees")),
  });
  let seq = 0;
  const request = (method: string, ...args: unknown[]) =>
    runtime.dispatch({ id: ++seq, method, args });
  try {
    await runtime.ready;
    await request("workspace:create", {
      project: repo,
      name: "First",
      selection: { kind: "folder" },
    });
    await request("workspace:create", {
      project: repo,
      name: "Second",
      selection: { kind: "folder" },
    });
    await request("workspace:create", {
      project: plain,
      name: "Plain",
      selection: { kind: "folder" },
    });
    const state = (await request("bootstrap")) as TerminalDesktopBootstrap;
    const first = state.workspaces.find((chat) => chat.name === "First")!;
    const second = state.workspaces.find((chat) => chat.name === "Second")!;
    const plainChat = state.workspaces.find((chat) => chat.name === "Plain")!;
    secondId = second.id;

    // Folder-level Open in Cursor path resolves the chat directory when no file is given.
    assert.equal(await request("workspace:cursor-path", first.id), repo);

    // Non-Git folder hides Git metadata.
    const plainDetails = (await request("workspace:details", plainChat.id)) as WorkspaceDetails;
    assert.equal(plainDetails.git, false);
    assert.equal(plainDetails.hostId, "local");

    // Git folder reports branch, diff stats, and lineage.
    store.createTask({
      id: "task-1",
      parentChatId: first.id,
      childChatId: second.id,
      role: "reviewer",
      title: "Check diff",
      status: "failed",
      workDirectory: repo,
      summary: "Lint error",
    });
    const repoDetails = (await request("workspace:details", first.id)) as WorkspaceDetails;
    assert.equal(repoDetails.git, true);
    assert.equal(repoDetails.branch, "main");
    assert.equal(repoDetails.dirty, true);
    assert.equal(repoDetails.insertions, 1);
    assert.equal(
      repoDetails.lineage.some((item) => item.kind === "task" && item.status === "failed"),
      true,
    );

    // Project scripts persist through workspace:preferences.
    const saved = (await request("workspace:preferences", repo, {
      repositoryPath: repo,
      setupScript: "",
      copyPaths: [],
      scripts: [{ id: "dev", name: "Dev server", command: "pnpm dev" }],
    })) as ProjectPreferences;
    assert.deepEqual(saved.scripts, [{ id: "dev", name: "Dev server", command: "pnpm dev" }]);
    const loaded = (await request("workspace:preferences", repo)) as ProjectPreferences;
    assert.deepEqual(loaded.scripts, [{ id: "dev", name: "Dev server", command: "pnpm dev" }]);

    // Branch switching is refused while another chat in the same folder is working.
    siblingWorking = true;
    await assert.rejects(
      () => request("workspace:switch-branch", first.id, "feat/next", true),
      /another chat in this folder is working/,
    );

    // Once the sibling is idle, branch switching succeeds and updates both sibling chats.
    siblingWorking = false;
    const afterSwitch = (await request(
      "workspace:switch-branch",
      first.id,
      "feat/next",
      true,
    )) as TerminalDesktopBootstrap;
    assert.equal(afterSwitch.workspaces.find((c) => c.id === first.id)?.branch, "feat/next");
    assert.equal(afterSwitch.workspaces.find((c) => c.id === second.id)?.branch, "feat/next");
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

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
import type {
  ProjectPreferences,
  TaskWorkspace,
  TerminalDesktopBootstrap,
  TerminalSnapshot,
  WorkspaceDetails,
  WorkspaceReview,
  WorkspaceSelection,
  WorkspaceTerminal,
} from "../shared/terminal-api.js";

const run = promisify(execFile);
async function until(predicate: () => boolean | Promise<boolean>) {
  const end = Date.now() + 5000;
  while (!(await predicate())) {
    if (Date.now() > end) throw new Error("Timed out waiting for terminal fixture.");
    await new Promise((done) => setTimeout(done, 20));
  }
}

type Request = (method: string, ...args: unknown[]) => Promise<unknown>;

async function createChat(
  request: Request,
  project: string,
  name: string,
  selection: WorkspaceSelection,
): Promise<{ state: TerminalDesktopBootstrap; workspace: TaskWorkspace }> {
  const bootstrap = async () => (await request("bootstrap")) as TerminalDesktopBootstrap;
  const known = new Set((await bootstrap()).workspaces.map((item) => item.id));
  await request("workspace:create", { project, name, selection });
  let state!: TerminalDesktopBootstrap;
  let workspace: TaskWorkspace | undefined;
  await until(async () => {
    state = await bootstrap();
    workspace = state.workspaces.find((item) => !known.has(item.id));
    return !!workspace && !state.operations.some((op) => op.phase !== "ready");
  });
  return { state, workspace: workspace! };
}

test("terminal desktop owns independent chats, live plain shells, Git review and worktree cleanup", async () => {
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
  const agents = {
    async refresh() {
      return terminalAgentCatalog.map((agent) => ({
        ...agent,
        installed: agent.id === "codex",
      }));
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
  const owned: number[] = [];
  try {
    await runtime.ready;
    let state = (await request("workspace:open", repo)) as TerminalDesktopBootstrap;
    // Adding a project only lists it; no chat exists until one is started inside it.
    assert.deepEqual(state.projects, [await realpath(repo)]);
    assert.equal(state.workspaces.length, 0);

    const first = await createChat(request, repo, "Primary", { kind: "folder" });
    const primary = first.workspace;
    const primaryShell = (await request("terminal:create", primary.id)) as WorkspaceTerminal;
    owned.push(primaryShell.pid);
    await request("terminal:write", primaryShell.id, "printf 'SHELL_READY\\n'\r");
    await until(async () =>
      ((await request("terminal:attach", primaryShell.id)) as TerminalSnapshot).buffer.includes(
        "SHELL_READY\r\n",
      ),
    );

    const worktree = await createChat(request, repo, "Isolated", {
      kind: "worktree",
      branch: "task-a",
    });
    const isolated = worktree.workspace;
    assert.notEqual(primary.id, isolated.id);
    const isolatedShell = (await request("terminal:create", isolated.id)) as WorkspaceTerminal;
    owned.push(isolatedShell.pid);
    await request(
      "terminal:write",
      isolatedShell.id,
      "printf 'isolated\\n' > proof.txt && printf 'FILE_SAVED\\n'\r",
    );
    await until(async () =>
      ((await request("terminal:attach", isolatedShell.id)) as TerminalSnapshot).buffer.includes(
        "FILE_SAVED\r\n",
      ),
    );
    assert.equal(await readFile(join(isolated.directory, "proof.txt"), "utf8"), "isolated\n");
    await assert.rejects(readFile(join(repo, "proof.txt")), /ENOENT/);

    state = (await request("workspace:select", primary.id)) as TerminalDesktopBootstrap;
    assert.equal(state.terminals.filter((terminal) => terminal.state === "running").length, 2);
    assert.equal(
      state.terminals.find((terminal) => terminal.workspaceId === isolated.id)!.id,
      isolatedShell.id,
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

    await request("terminal:close", isolatedShell.id);
    await assert.rejects(request("worktrees:remove", isolated.id), /contains staged/);
    await rm(join(isolated.directory, "proof.txt"));
    state = (await request("worktrees:remove", isolated.id)) as TerminalDesktopBootstrap;
    assert.ok(state.workspaces.find((workspace) => workspace.id === isolated.id)!.removedAt);

    await request("workspace:rename", primary.id, "Persistent chat");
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
    assert.equal(state.activeWorkspaceId, primary.id);
    assert.equal(
      state.workspaces.find((workspace) => workspace.id === primary.id)!.name,
      "Persistent chat",
    );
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

test("workspace archive drains shell terminals, preserves metadata and restores without launching tabs", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "kairo-workspace-runtime-")));
  const store = await SqliteTerminalSessionStore.open(join(root, "state.sqlite"));
  const target = store.addChat({
    directory: root,
    projectPath: root,
    kind: "folder",
    managed: false,
  });
  const runtime = await createTerminalDesktopRuntime(() => {}, {
    store,
    agents: {
      async refresh() {
        return [
          {
            ...terminalAgentCatalog.find((a) => a.id === "codex")!,
            installed: true,
          },
        ];
      },
    },
  });
  let counter = 0;
  const request = (method: string, ...args: unknown[]) =>
    runtime.dispatch({ id: ++counter, method, args });
  try {
    await runtime.ready;
    const shell = (await request("terminal:create", target.id)) as { id: string; pid: number };
    await request("workspace:tab", target.id, `terminal:${shell.id}`);
    await request("workspace:rename", target.id, "New name");
    await request("workspace:pin", target.id, true);
    await request("workspace:archive", target.id);
    let snapshot = (await request("bootstrap")) as TerminalDesktopBootstrap;
    assert.equal(snapshot.terminals.length, 0);
    assert.equal(snapshot.activeWorkspaceId, undefined);
    assert.equal(snapshot.workspaces[0].name, "New name");
    assert.equal(snapshot.workspaces[0].pinned, true);
    assert.ok(snapshot.workspaces[0].archivedAt);
    const reopened = (await request("workspace:open", root)) as TerminalDesktopBootstrap;
    assert.ok(reopened.projects.includes(root));
    assert.deepEqual(await request("worktrees:list", root), []);
    await assert.rejects(request("terminal:create", target.id), /Restore/);
    await request("workspace:restore", target.id);
    snapshot = (await request("workspace:select", target.id)) as TerminalDesktopBootstrap;
    assert.equal(snapshot.terminals.length, 0);
    await assert.rejects(request("workspace:tab", target.id, "terminal:foreign"), /belonging/);
    assert.throws(() => process.kill(shell.pid, 0), { code: "ESRCH" });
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

test("navigation bootstrap omits preparation bodies while detail requests preserve them", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-navigation-details-"));
  const store = await SqliteTerminalSessionStore.open(join(root, "sessions.sqlite"));
  store.addChat({
    projectPath: root,
    directory: root,
    kind: "folder",
    managed: false,
  });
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
    },
  });
  const request = (method: string, ...args: unknown[]) => runtime.dispatch({ id: 1, method, args });
  try {
    const navigation = (await request("bootstrap", true)) as TerminalDesktopBootstrap;
    assert.equal("output" in navigation.operations[0], false);
    assert.equal("preferences" in navigation.operations[0], false);
    assert.equal(
      ((await request("workspace:operation", "preparation")) as { output: string }).output,
      "setup output",
    );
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
    agents: { refresh: async () => [] },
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
      }));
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
      }));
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

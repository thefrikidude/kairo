import { endsUnanswered, INTERRUPTED_NOTICE } from "../../../infrastructure/acp/interrupted.js";
import { homedir, hostname } from "node:os";
import {
  NativeSessionReader,
  freshNativeCandidates,
  type NativeSessionLookup,
} from "../../../infrastructure/agents/native-session-reader.js";
import { WorkspaceLifecycle } from "./workspace-lifecycle.js";
import { UsageService } from "../../../infrastructure/usage/usage-service.js";
import { readCodexUsage } from "../../../infrastructure/usage/codex-usage.js";
import { readClaudeUsage } from "../../../infrastructure/usage/claude-usage.js";
import type {
  ChatLineageItem,
  WorkspaceCreation,
  WorkspaceDetails,
} from "../../../domain/task-workspace.js";
import { realpathSync } from "node:fs";
import { mkdir, open, realpath, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { stateDir } from "../../../infrastructure/filesystem/platform-paths.js";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { GitWorkspaces } from "../../../infrastructure/repository/git-workspaces.js";
import { GitActions, gitSummary } from "../../../infrastructure/repository/git-actions.js";
import { SqliteTerminalSessionStore } from "../../../infrastructure/persistence/sqlite-terminal-session-store.js";
import { TerminalAgentDiscovery } from "../../../infrastructure/agents/terminal-agent-discovery.js";
import { WorkspaceTerminals } from "../../../infrastructure/terminal/workspace-terminals.js";
import {
  agentDefinition,
  terminalAgentCatalog,
  normalizeNativeSession,
  canResumeAgent,
  nativePickerArgs,
} from "../../../infrastructure/agents/terminal-agent-catalog.js";
import { WorkspaceFiles } from "../../../infrastructure/tools/workspace-files.js";
import {
  workspaceReview,
  changedFileReview,
  type ReviewScope,
} from "../../../infrastructure/tools/workspace-review.js";
import type { WorkspaceTerminal } from "../../../domain/workspace-terminal.js";
import type {
  TerminalSession,
  TerminalAgentInfo,
  SessionStartMode,
} from "../../../domain/terminal-agent.js";
import type { AgentStatus, ChatEvent } from "../../../domain/chat.js";
import { AcpChats, acpCommand } from "../../../infrastructure/acp/acp-chats.js";
import { Orchestrator } from "../../../infrastructure/orchestrator/orchestrator.js";
import type { TerminalDesktopBootstrap } from "../shared/terminal-api.js";

export type TerminalDesktopRequest = { id: number; method: string; args: unknown[] };
type Emitter = (event: string, payload: unknown) => void;
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const overlaps = (a: string, b: string) => {
  const contains = (parent: string, child: string) => {
    const path = relative(parent, child);
    return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
  };
  return contains(a, b) || contains(b, a);
};

const chatKinds = ["user", "agent", "notice", "switch", "tool_call", "permission"] as const;
/** Checks one message coming over IPC before it is stored. */
function chatEvent(value: unknown): Omit<ChatEvent, "id" | "createdAt"> {
  const event = (value ?? {}) as Record<string, unknown>;
  if (!chatKinds.includes(event.kind as ChatEvent["kind"]) || typeof event.text !== "string")
    throw new Error("A chat message needs a kind and text.");
  if (event.text.length > 200_000) throw new Error("This message is too long.");
  return {
    kind: event.kind as ChatEvent["kind"],
    text: event.text,
    agentId: chatAgent(event.agentId),
  };
}
const chatAgent = (value: unknown) =>
  typeof value === "string" && value.length <= 200 ? value : undefined;

/** CLI terminals replace task/chat protocols. Git/file ownership remains workspace scoped. */
export async function createTerminalDesktopRuntime(
  emitEvent: Emitter,
  options: {
    store?: SqliteTerminalSessionStore;
    agents?: Pick<TerminalAgentDiscovery, "refresh" | "launch"> & {
      path?(): Promise<string>;
      locate?(command: string): Promise<string | undefined>;
    };
    chats?: AcpChats;
    worktrees?: GitWorkspaces;
    terminals?: WorkspaceTerminals;
    nativeReader?: NativeSessionReader;
    /** Look up what each installed chat agent offers (models, effort, modes) in the background. */
    probe?: boolean;
  } = {},
) {
  const store = options.store ?? (await SqliteTerminalSessionStore.open());
  const agents = options.agents ?? new TerminalAgentDiscovery();
  const nativeReader = options.nativeReader ?? new NativeSessionReader();
  const captures = new Map<
    string,
    { lookup: NativeSessionLookup; baseline: Map<string, number> }
  >();
  const sessionNotices: Record<string, string> = {};
  let capturePromise: Promise<void> | undefined;
  let nativeTimer: ReturnType<typeof setTimeout> | undefined;
  const git = options.worktrees ?? new GitWorkspaces();
  const gitActions = new GitActions();
  let closed = false;
  let closePromise: Promise<void> | undefined;
  let catalog: TerminalAgentInfo[] = [];
  const sessionErrors: Record<string, string> = {};
  const starts = new Map<string, Promise<void>>();
  const removing = new Set<string>();
  const mutations = new Set<Promise<unknown>>();
  const pendingTerminalCreates = new Map<string, number>();
  function emit(event: string, payload: unknown): void {
    if (closed) return;
    emitEvent(event, payload);
  }
  let agentPath: string | undefined;
  let claudePath: string | undefined;
  // Nothing is running after a restart, so tasks that were still going did not finish.
  store.interruptTasks();
  store.interruptToolCalls();
  const orchestrator: Orchestrator = new Orchestrator({
    store,
    chats: () => chats,
    createChild: async (parent, title, isolation) => {
      // Inside a Git project a task gets its own worktree unless asked to share; elsewhere it
      // shares the parent's folder. Asking for a worktree outside Git fails with Git's reason.
      const inGit =
        !!parent.projectPath &&
        (await git.refs(parent.projectPath).then(
          (r) => r.git,
          () => false,
        ));
      if (isolation === "worktree" || (isolation !== "shared" && inGit)) {
        const child = await lifecycle.createForTask({
          // A chat with no project has a plain folder, so Git explains why it cannot have one.
          project: parent.projectPath ?? parent.directory,
          name: title,
          // The child starts from the parent's branch, so it sees the work committed there.
          baseRef: parent.branch,
          parentChatId: parent.id,
        });
        emit("sessions:changed", undefined);
        return { id: child.id, directory: child.directory };
      }
      // A shared child is another chat in the parent's folder, in the parent's project.
      const child = store.addChat({
        projectPath: parent.projectPath,
        directory: parent.directory,
        kind: parent.kind,
        branch: parent.branch,
        baseCommit: parent.baseCommit,
        managed: false,
        name: title,
        parentChatId: parent.id,
      });
      emit("sessions:changed", undefined);
      return { id: child.id, directory: parent.directory };
    },
    agents: async () => {
      // Children start their agents without going through chat:send, so find the paths here.
      agentPath ??= await agents.path?.();
      claudePath ??= await agents.locate?.("claude");
      return (await agents.refresh()).map(({ id, name, installed }) => ({ id, name, installed }));
    },
    changed: (id) => emit("chat:changed", id),
    // Saved preference in Settings wins; otherwise fall back to KAIRO_ORCHESTRATOR=1.
    enabled: store.orchestratorEnabled() ?? process.env.KAIRO_ORCHESTRATOR === "1",
  });
  const chats: AcpChats =
    options.chats ??
    new AcpChats({
      append: (id, events, agentId) => store.appendChat(id, events, agentId),
      changed: (id) => {
        emit("chat:changed", id);
        orchestrator.onChange(id);
      },
      tools: {
        open: (id) => orchestrator.open(id),
        close: (id) => orchestrator.closeSession(id),
      },
      finished: (id, outcome) => {
        orchestrator.finished(id, outcome);
        // A reply has just used some of the plan, so the numbers are read again.
        const agentId = store.chatThread(id).agentId;
        if (agentId) void refreshUsage(agentId, false);
      },
      loadState: (id) => store.chatAgentState(id),
      saveSession: (id, agentId, sessionId) => store.saveChatAgentSession(id, agentId, sessionId),
      sessionFor: (id, agentId) => store.chatAgentSession(id, agentId),
      history: (id) => store.chatThread(id).events,
      handoffMark: (id, agentId) => store.chatHandoffMark(id, agentId),
      saveHandoff: (id, record) => store.saveChatHandoff(id, record),
      agentName: (agentId) => agentDefinition(agentId).name,
      saveConfig: (id, config) => store.saveChatConfig(id, config),
      stallMs: Number(process.env.KAIRO_STALL_MS) || undefined,
      saveTool: (id, call) => store.saveToolCall(id, call),
      cachedConfig: (agentId) => store.agentConfig(agentId),
      agentChoices: (agentId) => store.agentChoices(agentId),
      saveAgentChoice: (agentId, configId, value) =>
        store.saveAgentChoice(agentId, configId, value),
      saveConfigOptions: (agentId, options) => store.saveAgentConfig(agentId, options),
      // A chat with no project has a private folder that is new for every chat, so those chats
      // share one list per agent; a project's commands can differ, so those are kept per folder.
      cachedCommands: (id, agentId, directory) =>
        store.agentCommands(agentId, store.workspace(id)?.projectPath ? directory : ""),
      saveCommands: (id, agentId, directory, commands) =>
        store.saveAgentCommands(
          agentId,
          store.workspace(id)?.projectPath ? directory : "",
          commands,
        ),
      command: (agentId) => acpCommand(agentId, agentPath, claudePath),
    });
  // How much of each agent's plan is used, read from the agent itself (see infrastructure/usage).
  const usage = new UsageService(
    {
      codex: async () =>
        readCodexUsage(
          (await agents.locate?.("codex")) ?? "codex",
          agentPath ? { ...process.env, PATH: agentPath } : process.env,
        ),
      claude: async () => {
        const command = acpCommand("claude", agentPath, claudePath);
        if (!command) throw new Error("Claude cannot chat in Kairo here.");
        const directory = join(chatsRoot(), "probe");
        await mkdir(directory, { recursive: true, mode: 0o700 });
        return readClaudeUsage(command, directory);
      },
    },
    () => emit("usage:changed", undefined),
    // Twenty seconds apart at the closest: a message ends, then the numbers are read again.
    20_000,
  );
  async function refreshUsage(agentId: string, force: boolean): Promise<void> {
    if (!usage.supports(agentId) || closed) return;
    if (!catalog.some((item) => item.id === agentId && item.installed)) return;
    agentPath ??= await agents.path?.();
    claudePath ??= await agents.locate?.("claude");
    await usage.refresh(agentId, force);
  }
  const terminals = options.terminals ?? new WorkspaceTerminals(emit);
  const archiving = new Set<string>();
  const lifecycle = new WorkspaceLifecycle(
    store,
    git,
    () => emit("sessions:changed", undefined),
    async (workspaceId, agentId) => {
      if (closed) return;
      const current = store.create(workspaceId, agentId);
      store.updateWorkspace(workspaceId, { lastTab: `session:${current.id}` });
      await start(current.id, "fresh");
      if (store.activeWorkspaceId() === workspaceId) store.setActiveSession(current.id);
      emit("sessions:changed", undefined);
    },
  );
  /** A chat's saved history with what its agent is offering and doing now. */
  function chatView(id: string) {
    const thread = store.chatThread(id);
    const live = chats.live(id);
    // Just after a switch the old agent may still be connected; its settings are not shown.
    const current = !thread.agentId || chats.agentOf(id) === thread.agentId;
    const config = current ? chats.config(id) : undefined;
    const commands = current ? chats.commands(id) : undefined;
    const tasks = orchestrator.tasksFor(id);
    return {
      ...thread,
      ...(live ? { live } : {}),
      ...(config ? { config } : {}),
      ...(commands ? { commands } : {}),
      ...(tasks.length ? { tasks } : {}),
    };
  }
  async function refreshWorkspace(id: string): Promise<void> {
    const value = store.workspace(id);
    if (!value || value.removedAt) return;
    try {
      store.refreshChat(id, await git.describe(value.directory));
      store.updateWorkspace(id, { unavailable: false });
    } catch {
      store.updateWorkspace(id, { unavailable: true });
    }
  }
  function session(id: unknown): TerminalSession {
    if (typeof id !== "string") throw new Error("Choose an agent session.");
    const value = store.get(id);
    if (!value) throw new Error("Session not found.");
    return value;
  }
  function workspace(id: unknown) {
    if (typeof id !== "string") throw new Error("Choose a chat.");
    const value = store.workspace(id);
    if (!value || value.removedAt) throw new Error("This chat was removed or is unavailable.");
    if (archiving.has(value.id)) throw new Error("This chat is being archived.");
    if (removing.has(value.id)) throw new Error("This chat is being removed.");
    return value;
  }
  function associatedWorkspace(id: unknown) {
    if (typeof id !== "string") throw new Error("Choose a chat or session.");
    return workspace(store.get(id)?.workspaceId ?? id);
  }
  /** A chat with no project gets a private folder here. */
  const chatsRoot = () => {
    const root = join(stateDir(), "chats");
    // Workspaces store resolved paths, so the group key must be resolved too (macOS /var symlink).
    try {
      return realpathSync(root);
    } catch {
      return root;
    }
  };

  function snapshot(navigationOnly = false): TerminalDesktopBootstrap {
    const active = store.activeSessionId();
    const activeSessionId =
      active &&
      store.get(active)?.archivedAt === undefined &&
      store.get(active) &&
      !store.workspace(store.get(active)!.workspaceId)?.archivedAt
        ? active
        : undefined;
    return {
      agents: catalog,
      sessions: store.list(),
      archivedSessions: navigationOnly ? [] : store.list(true),
      workspaces: store.workspaces(true),
      projects: store.projects(),
      chatsRoot: chatsRoot(),
      terminals: terminals.list(),
      activeSessionId,
      activeWorkspaceId: activeSessionId
        ? store.get(activeSessionId)!.workspaceId
        : store.activeWorkspaceId(),
      sessionErrors: { ...sessionErrors },
      sessionNotices: { ...sessionNotices },
      orchestratorEnabled: orchestrator.isEnabled(),
      operations: store.operations().map((operation) => {
        if (!navigationOnly) return operation;
        const { preferences, copiedPaths, output, ...summary } = operation;
        return summary;
      }),
    };
  }
  async function captureNative(runningOnly = false): Promise<void> {
    if (capturePromise) return capturePromise;
    const pending = (async () => {
      const running = new Set(
        terminals
          .list()
          .filter((terminal) => terminal.state === "running")
          .map((terminal) => terminal.sessionId),
      );
      const reads = new Map<string, ReturnType<NativeSessionReader["list"]>>();
      for (const [id, entry] of captures) {
        if (runningOnly && !running.has(id)) continue;
        const key = JSON.stringify(entry.lookup);
        let read = reads.get(key);
        if (!read) {
          read = nativeReader.list(entry.lookup);
          reads.set(key, read);
        }
        const records = await read;
        if (captures.get(id) !== entry || !store.get(id)) continue;
        const candidates = freshNativeCandidates(
          records,
          entry.baseline,
          entry.lookup.includeExisting,
        );
        if (candidates.length > 1) {
          const notice =
            "More than one native conversation changed in this chat. Save an exact Resume ID before reopening.";
          if (sessionNotices[id] !== notice) {
            store.clearNativeSession(id);
            sessionNotices[id] = notice;
            emit("sessions:changed", undefined);
          }
          continue;
        }
        const candidate = candidates[0];
        if (!candidate) continue;
        const previous = store.get(id)!.nativeSession;
        if (previous?.id !== candidate.id || previous.transcriptPath !== candidate.transcriptPath) {
          store.setNativeSession(id, candidate);
          sessionNotices[id] = "Native conversation saved. Reopening resumes this exact session.";
          emit("sessions:changed", undefined);
        }
        entry.baseline.set(candidate.id, candidate.updatedAt);
      }
    })();
    capturePromise = pending;
    try {
      await pending;
    } finally {
      if (capturePromise === pending) capturePromise = undefined;
    }
  }
  async function start(id: string, mode: SessionStartMode = "auto"): Promise<void> {
    const pending = starts.get(id);
    if (pending) return pending;
    const launching = (async () => {
      let current = session(id);
      if (current.archivedAt) throw new Error("Restore this session before opening its terminal.");
      const target = workspace(current.workspaceId);
      if (
        target.archivedAt ||
        target.unavailable ||
        (lifecycle.busy(target.id) &&
          store.operations().some((op) => op.workspaceId === target.id && op.phase !== "ready"))
      )
        throw new Error("Restore this chat or finish preparation before starting an agent.");
      const existing = terminals.list().find((terminal) => terminal.sessionId === id);
      if (existing?.state === "running") return;
      if (existing) {
        await captureNative();
        await terminals.closeTerminal(existing.id);
        await captureNative();
        current = session(id);
      }
      await git.executionRoot(target.directory);
      try {
        const recovering = mode !== "fresh" && !!current.lastStartedAt;
        const picker =
          mode === "picker" ||
          (recovering && !current.nativeSession && !!nativePickerArgs(current.agentId));
        if (mode === "picker" && !nativePickerArgs(current.agentId))
          throw new Error("Save this agent's exact native session ID to resume it.");
        if (recovering && !current.nativeSession && canResumeAgent(current.agentId) && !picker)
          throw new Error(
            "This agent supports resume, but its native session ID is missing. Save a Resume ID, or choose Start fresh.",
          );
        const launch = await agents.launch(
          current.agentId,
          current.id,
          mode === "fresh" || picker ? undefined : current.nativeSession,
          picker,
          target.directory,
        );
        const since = Date.now();
        const lookup: NativeSessionLookup = {
          agentId: current.agentId,
          directory: target.directory,
          since,
          includeExisting: picker,
          env: launch.env,
        };
        const sharedNativeWorkspace = [
          ...new Set([
            ...terminals
              .list()
              .filter((terminal) => terminal.state === "running")
              .map((terminal) => terminal.sessionId)
              .filter((value): value is string => !!value),
            ...starts.keys(),
          ]),
        ].some((otherId) => {
          const other = store.get(otherId);
          return (
            otherId !== id &&
            other?.agentId === current.agentId &&
            store.workspace(other.workspaceId)?.directory === target.directory
          );
        });
        if (sharedNativeWorkspace) {
          // Cwd metadata cannot identify which of two concurrent CLIs owns a new conversation.
          // Preserve IDs already captured before sharing began, and do not guess new ones.
          for (const [otherId, capture] of captures)
            if (
              capture.lookup.agentId === current.agentId &&
              capture.lookup.directory === target.directory
            )
              captures.delete(otherId);
        }
        if (!sharedNativeWorkspace && nativeReader.supports(current.agentId)) {
          const baseline = new Map(
            (await nativeReader.list(lookup)).map((entry) => [entry.id, entry.updatedAt]),
          );
          captures.set(id, { lookup, baseline });
        }
        if (closed) throw new Error("Kairo is shutting down.");
        await terminals.createAgent(target.id, target.directory, launch);
        if (mode === "fresh" || picker) store.clearNativeSession(id);
        store.markStarted(id, since);
        sessionNotices[id] =
          sharedNativeWorkspace && !current.nativeSession
            ? "Shared workspace: use the CLI’s conversation picker to recover this conversation; automatic identity capture is unavailable while matching agents share a directory."
            : picker
              ? "Choose a conversation in the agent's native resume picker."
              : current.nativeSession && mode !== "fresh"
                ? "Resumed the saved native conversation."
                : !canResumeAgent(current.agentId)
                  ? "This agent starts a fresh conversation each time. Its workspace remains saved."
                  : nativeReader.supports(current.agentId)
                    ? "Waiting for the CLI to save its native session identity…"
                    : "Save the agent's native Resume ID before restarting to continue this conversation.";
        if (closed) throw new Error("Kairo is shutting down.");
        delete sessionErrors[id];
      } catch (error) {
        captures.delete(id);
        sessionErrors[id] = errorText(error);
        throw error;
      }
    })();
    starts.set(id, launching);
    try {
      await launching;
    } finally {
      if (starts.get(id) === launching) starts.delete(id);
    }
  }
  async function stop(id: string): Promise<void> {
    await captureNative();
    const pending = starts.get(id);
    if (pending) await pending.catch(() => {});
    for (const terminal of terminals.list().filter((terminal) => terminal.sessionId === id))
      await terminals.closeTerminal(terminal.id);
    await captureNative();
    captures.delete(id);
  }
  function requireStopped(id: string): void {
    if (starts.has(id) || terminals.list().some((terminal) => terminal.sessionId === id))
      throw new Error("Stop this session's terminal before archiving or deleting it.");
  }
  const ready = (async () => {
    // Nothing can be answering yet, so a chat whose last message got no outcome was cut off by
    // the backend stopping; say so rather than leaving the person to wonder.
    for (const { workspaceId } of store.chatSummaries()) {
      if (endsUnanswered(store.chatThread(workspaceId).events))
        store.appendChat(workspaceId, [{ kind: "notice", text: INTERRUPTED_NOTICE }]);
    }
    catalog = await agents.refresh();
    await lifecycle.reconcile();
    const pending = [...store.workspaces()];
    await Promise.all(
      Array.from({ length: Math.min(4, pending.length) }, async () => {
        let value;
        while ((value = pending.shift())) {
          await refreshWorkspace(value.id);
        }
      }),
    );
    if (!closed) {
      let delay = 1500;
      const poll = async () => {
        if (closed) return;
        if (captures.size) {
          const before = JSON.stringify([...captures.values()].map((entry) => [...entry.baseline]));
          await captureNative(true).catch(() => {});
          const after = JSON.stringify([...captures.values()].map((entry) => [...entry.baseline]));
          delay = before === after ? Math.min(5000, delay + 500) : 1500;
        } else delay = 5000;
        if (!closed) {
          nativeTimer = setTimeout(poll, delay);
          nativeTimer.unref();
        }
      };
      nativeTimer = setTimeout(poll, delay);
      nativeTimer.unref();
    }
    const active = store.activeSessionId();
    if (
      active &&
      store.get(active) &&
      !store.get(active)!.archivedAt &&
      !store.workspace(store.get(active)!.workspaceId)?.archivedAt
    )
      await start(active).catch((error) => {
        sessionErrors[active] = errorText(error);
      });
  })();
  // Each chat agent's models and settings are read once in the background, and again when they are
  // a day old, so the pickers are there the moment a chat opens instead of after the agent starts.
  if (options.probe && process.env.KAIRO_NO_PROBE !== "1") {
    void (async () => {
      await ready.catch(() => {});
      const found = await agents.refresh().catch(() => []);
      if (!catalog.length) catalog = found;
      agentPath ??= await agents.path?.();
      claudePath ??= await agents.locate?.("claude");
      const root = join(chatsRoot(), "probe");
      await mkdir(root, { recursive: true, mode: 0o700 });
      for (const { id, installed } of found) {
        if (closed) return;
        if (!installed || !chats.supports(id)) continue;
        const age = store.agentConfigAge(id);
        if (age !== undefined && age < 24 * 60 * 60 * 1000) continue;
        const timeout = new Promise<void>((_, reject) =>
          setTimeout(() => reject(new Error("The agent took too long to start.")), 90_000).unref(),
        );
        await Promise.race([chats.probe(id, root), timeout]).catch(() => {});
      }
      for (const { id, installed } of found) if (installed) void refreshUsage(id, false);
    })();
  }
  async function close(): Promise<void> {
    if (closePromise) return closePromise;
    closed = true;
    chats.close();
    orchestrator.close();
    terminals.beginClose();
    if (nativeTimer) clearTimeout(nativeTimer);
    closePromise = (async () => {
      await ready.catch(() => {});
      await lifecycle.close();
      await Promise.allSettled([...mutations, ...starts.values()]);
      await lifecycle.close();
      try {
        await captureNative();
        await terminals.close();
        await captureNative();
      } finally {
        captures.clear();
        store.close();
      }
    })();
    return closePromise;
  }
  async function handle(request: TerminalDesktopRequest): Promise<unknown> {
    const [first, second, third] = request.args;
    switch (request.method) {
      case "bootstrap":
        return snapshot(first === true);
      case "sessions:archived":
        return store.list(true);
      case "workspace:operation": {
        if (typeof first !== "string") throw new Error("Choose a preparation operation.");
        const operation = store.operations().find((operation) => operation.id === first);
        if (!operation) throw new Error("Preparation not found.");
        return operation;
      }
      case "agents:homepage":
        return agentDefinition(first).homepage;
      case "agents:refresh":
        catalog = await agents.refresh();
        return catalog;
      case "workspace:open": {
        if (typeof first !== "string") throw new Error("Choose a folder.");
        // Adding a project only lists it; chats are created inside it on demand.
        store.registerProject((await git.describe(first)).repositoryPath);
        return snapshot();
      }
      case "chat:create": {
        // JSON transport turns an omitted agent into null.
        if (first != null && typeof first !== "string")
          throw new Error("Choose an installed agent.");
        if (first) {
          agentDefinition(first);
          if (!(await agents.refresh()).find((agent) => agent.id === first)?.installed)
            throw new Error("Install this agent, then refresh the agent list.");
        }
        const root = chatsRoot();
        await mkdir(root, { recursive: true, mode: 0o700 });
        const resolvedRoot = await realpath(root);
        const directory = join(resolvedRoot, randomUUID().slice(0, 8));
        await mkdir(directory, { mode: 0o700 });
        const target = store.addChat({
          directory,
          kind: "folder",
          managed: false,
          name: "New chat",
        });
        store.setActiveSession(undefined);
        store.setActiveWorkspace(target.id);
        if (first) {
          const current = store.create(target.id, first);
          store.setActiveSession(current.id);
          await start(current.id, "fresh");
        }
        return snapshot();
      }
      case "workspace:delete": {
        // Deleting always archives first so terminals and agent sessions stop cleanly.
        const target = workspace(first);
        if (!target.archivedAt)
          await handle({ ...request, method: "workspace:archive", args: [target.id] });
        // Chats can share a folder (a task shares its parent's), so a folder is only removed
        // with the last chat that uses it.
        const shared = store
          .workspaces()
          .some(
            (other) =>
              other.id !== target.id && !other.removedAt && other.directory === target.directory,
          );
        if (target.managed && !shared)
          await handle({ ...request, method: "worktrees:remove", args: [target.id] });
        else {
          // Only private chat folders are ours to delete; project folders stay on disk.
          if (!shared && dirname(target.directory) === chatsRoot())
            await rm(target.directory, { recursive: true, force: true });
          store.markWorkspaceRemoved(target.id);
        }
        for (const current of [...store.list(), ...store.list(true)].filter(
          (item) => item.workspaceId === target.id,
        ))
          store.delete(current.id);
        chats.closeChat(target.id);
        store.deleteChat(target.id);
        return snapshot();
      }
      case "project:remove": {
        if (typeof first !== "string") throw new Error("Choose a project.");
        // Deleting a project deletes its chats: worktrees go through Git's own safety checks,
        // while the project folder is never removed from disk.
        for (const owned of store
          .workspaces()
          .filter((item) => item.projectPath === first && !item.removedAt))
          await handle({ ...request, method: "workspace:delete", args: [owned.id] });
        store.removeProject(first);
        return snapshot();
      }
      case "workspace:select": {
        const target = workspace(first);
        if (target.archivedAt) throw new Error("Restore this chat first.");
        const refreshing = refreshWorkspace(target.id).then(() =>
          emit("sessions:changed", undefined),
        );
        mutations.add(refreshing);
        void refreshing.finally(() => mutations.delete(refreshing)).catch(() => {});
        store.setActiveSession(undefined);
        store.setActiveWorkspace(target.id);
        if (target.lastTab?.startsWith("session:")) {
          const saved = store.get(target.lastTab.slice(8));
          if (saved && saved.workspaceId === target.id && !saved.archivedAt)
            store.setActiveSession(saved.id);
        }
        return snapshot();
      }
      case "workspace:create": {
        const input = first as WorkspaceCreation;
        if (input?.agentId) {
          agentDefinition(input.agentId);
          if (!(await agents.refresh()).find((agent) => agent.id === input.agentId)?.installed)
            throw new Error("Install the selected agent first.");
        }
        await lifecycle.create(input);
        return snapshot();
      }
      case "workspace:preferences":
        if (typeof first !== "string") throw new Error("Choose a project.");
        return lifecycle.preferences(first, second);
      case "workspace:refs": {
        if (typeof first !== "string") throw new Error("Choose a project.");
        const prefs = await lifecycle.preferences(first);
        return git.refs(first, prefs.baseRef, second === true);
      }
      case "workspace:refresh": {
        await refreshWorkspace(workspace(first).id);
        return snapshot();
      }
      case "workspace:rename":
        if (typeof second !== "string") throw new Error("Enter a workspace name.");
        store.updateWorkspace(workspace(first).id, { name: second });
        return snapshot();
      case "workspace:pin":
        if (typeof second !== "boolean") throw new Error("Choose a pin state.");
        store.updateWorkspace(workspace(first).id, { pinned: second });
        return snapshot();
      case "workspace:tab": {
        const target = workspace(first);
        if (
          typeof second !== "string" ||
          !(
            (second.startsWith("session:") &&
              store.get(second.slice(8))?.workspaceId === target.id) ||
            (second.startsWith("terminal:") &&
              terminals.list(target.id).some((t) => t.id === second.slice(9)))
          )
        )
          throw new Error("Choose a tab belonging to this chat.");
        store.updateWorkspace(target.id, { lastTab: second });
        if (second.startsWith("terminal:")) {
          store.setActiveSession(undefined);
          store.setActiveWorkspace(target.id);
        }
        emit("sessions:changed", undefined);
        return;
      }
      case "workspace:archive": {
        const target = workspace(first);
        if (lifecycle.busy(target.id))
          throw new Error("Cancel or finish preparation before archiving.");
        archiving.add(target.id);
        try {
          for (const current of [...store.list(), ...store.list(true)].filter(
            (s) => s.workspaceId === target.id,
          ))
            await stop(current.id);
          while (pendingTerminalCreates.get(target.id))
            await new Promise((done) => setTimeout(done, 10));
          for (const terminal of terminals.list(target.id))
            await terminals.closeTerminal(terminal.id);
          store.updateWorkspace(target.id, { archivedAt: Date.now() });
          if (store.activeWorkspaceId() === target.id) {
            store.setActiveSession(undefined);
            store.setActiveWorkspace(undefined);
          }
        } finally {
          archiving.delete(target.id);
        }
        return snapshot();
      }
      case "workspace:restore":
        store.updateWorkspace(workspace(first).id, { archivedAt: null });
        await refreshWorkspace(String(first));
        return snapshot();
      case "workspace:cancel":
        if (typeof first !== "string") throw new Error("Choose a preparation.");
        lifecycle.cancel(first);
        return snapshot();
      case "workspace:retry":
        if (typeof first !== "string") throw new Error("Choose a preparation.");
        await lifecycle.retry(first);
        return snapshot();
      case "session:new": {
        // An agent terminal opens as a new tab of a chat, in that chat's folder.
        agentDefinition(first);
        if (typeof first !== "string" || typeof second !== "string")
          throw new Error("Choose an installed agent and a chat.");
        if (!(await agents.refresh()).find((agent) => agent.id === first)?.installed)
          throw new Error("Install this agent, then refresh the agent list.");
        const target = workspace(second);
        if (target.archivedAt || target.unavailable || lifecycle.busy(target.id))
          throw new Error(
            "Restore an available chat and finish preparation before adding an agent.",
          );
        const current = store.create(target.id, first);
        store.setActiveSession(current.id);
        await start(current.id, "fresh");
        return snapshot();
      }
      case "session:open":
      case "session:start": {
        const current = session(first);
        if (workspace(current.workspaceId).archivedAt) throw new Error("Restore this chat first.");
        store.setActiveSession(current.id);
        const mode: SessionStartMode = second === "fresh" || second === "picker" ? second : "auto";
        await start(current.id, mode);
        return snapshot();
      }
      case "session:stop": {
        const current = session(first);
        await stop(current.id);
        return snapshot();
      }
      case "session:native": {
        const current = session(first);
        requireStopped(current.id);
        store.setNativeSession(current.id, normalizeNativeSession(second));
        return snapshot();
      }
      case "session:rename": {
        const current = session(first);
        store.rename(current.id, second);
        return snapshot();
      }
      case "session:archive": {
        const current = session(first);
        await stop(current.id);
        requireStopped(current.id);
        store.archive(current.id);
        if (store.activeSessionId() === current.id) store.setActiveSession(undefined);
        return snapshot();
      }
      case "session:restore": {
        store.restore(session(first).id);
        return snapshot();
      }
      case "session:delete": {
        const current = session(first);
        requireStopped(current.id);
        store.delete(current.id);
        delete sessionErrors[current.id];
        return snapshot();
      }
      case "sessions:delete-archived": {
        for (const current of store.list(true)) requireStopped(current.id);
        for (const current of store.list(true)) store.delete(current.id);
        return snapshot();
      }
      case "worktrees:list": {
        if (typeof first !== "string") throw new Error("Choose a project.");
        return git.list(first);
      }
      case "worktrees:remove": {
        const target = workspace(first);
        if (!target.archivedAt && store.list().some((current) => current.workspaceId === target.id))
          throw new Error("Archive associated sessions before removing this worktree.");
        if (lifecycle.busy(target.id)) throw new Error("Cancel or finish preparation first.");
        removing.add(target.id);
        try {
          if (
            pendingTerminalCreates.get(target.id) ||
            [...starts.keys()].some((id) => store.get(id)?.workspaceId === target.id) ||
            terminals.hasProcesses(target.directory, overlaps)
          )
            throw new Error("Close this chat's terminals before removing its worktree.");
          if (!target.projectPath)
            throw new Error("Only worktrees created by Kairo can be removed here.");
          await git.remove({ ...target, repositoryPath: target.projectPath });
          store.markWorkspaceRemoved(target.id);
          return snapshot();
        } finally {
          removing.delete(target.id);
        }
      }
      case "terminal:list":
        return terminals.list(typeof first === "string" ? first : undefined);
      case "terminal:create": {
        const target = workspace(first);
        if (target.archivedAt || target.unavailable)
          throw new Error("Restore an available chat before opening a terminal.");
        pendingTerminalCreates.set(target.id, (pendingTerminalCreates.get(target.id) ?? 0) + 1);
        try {
          // A chat with no project has only a private folder, so its shell opens in the home
          // folder instead; any other chat's shell opens where its agent works.
          const directory = target.projectPath ? target.directory : homedir();
          return await terminals.create(target.id, directory, second === true);
        } finally {
          pendingTerminalCreates.set(target.id, (pendingTerminalCreates.get(target.id) ?? 1) - 1);
        }
      }
      case "terminal:attach":
        if (typeof first !== "string") throw new Error("Choose a terminal.");
        return terminals.attach(first);
      case "terminal:detach":
        if (typeof first !== "string") throw new Error("Choose a terminal.");
        terminals.detach(first);
        return;
      case "terminal:ack":
        if (typeof first !== "string") throw new Error("Choose a terminal.");
        terminals.acknowledge(first, second);
        return;
      case "terminal:write":
        if (typeof first !== "string") throw new Error("Choose a terminal.");
        terminals.input(first, second);
        return;
      case "terminal:resize":
        if (typeof first !== "string") throw new Error("Choose a terminal.");
        terminals.resize(first, second, third);
        return;
      case "chat:thread":
        if (typeof first !== "string") throw new Error("Choose a chat.");
        return chatView(first);
      case "chat:background-output": {
        if (typeof first !== "string" || typeof second !== "string")
          throw new Error("Choose a chat and a command.");
        const call = store.toolCalls(first).find((item) => item.id === second);
        const file = call?.background ? call.outputFile : undefined;
        // The path came from the agent, so only the kind of file a background command writes is read.
        if (!file || !file.endsWith(".output")) return "";
        try {
          const handle = await open(file, "r");
          try {
            const { size } = await handle.stat();
            const length = Math.min(size, 64_000);
            const buffer = Buffer.alloc(length);
            await handle.read(buffer, 0, length, size - length);
            return buffer.toString("utf8");
          } finally {
            await handle.close();
          }
        } catch {
          return "";
        }
      }
      case "daemon:status": {
        // What would be lost if the backend stopped now: terminals still running and chats
        // that are replying or have background commands.
        const terminalsRunning = terminals.list().filter((t) => t.state === "running").length;
        const chatsBusy = chats.busyCount();
        return { busy: terminalsRunning + chatsBusy > 0, terminalsRunning, chatsBusy };
      }
      case "usage:get":
        return usage.all();
      case "usage:refresh":
        if (typeof first !== "string") throw new Error("Choose an agent.");
        await refreshUsage(first, true);
        return;
      case "chat:overview": {
        const open = new Map(
          store
            .workspaces()
            .filter((item) => !item.archivedAt && !item.removedAt)
            .map((item) => [item.id, item]),
        );
        const clip = (text: string | undefined) =>
          text && text.length > 160 ? `${text.slice(0, 159)}…` : text;
        const items: AgentStatus[] = [];
        for (const summary of store.chatSummaries()) {
          const item = open.get(summary.workspaceId);
          if (!item) continue;
          const live = chats.status(summary.workspaceId);
          items.push({
            id: item.id,
            source: "chat",
            title: item.name ?? item.branch ?? basename(item.directory),
            project: item.projectPath ? basename(item.projectPath) : "No project",
            agentId: summary.agentId,
            agentIds: summary.agentIds,
            ...(live ?? {
              state: "idle" as const,
              detail: clip(summary.lastText),
              since: summary.lastAt ?? 0,
            }),
          });
        }
        return items;
      }
      case "chat:send": {
        if (typeof first !== "string" || typeof second !== "string")
          throw new Error("Choose a chat and write a message.");
        const target = workspace(first);
        const body = chatEvent({ kind: "user", text: second.trim() });
        if (!body.text) throw new Error("Write a message first.");
        // An untitled chat takes its name from the first thing asked of it.
        if (
          target.name === "New chat" &&
          !store.chatThread(target.id).events.some((event) => event.kind === "user")
        ) {
          const title = body.text.split(/\s+/).slice(0, 6).join(" ").slice(0, 60);
          store.updateWorkspace(target.id, { name: title });
          emit("sessions:changed", undefined);
        }
        // While the agent is waiting on a question of its own, the next message is the answer.
        if (chats.asking(target.id)) {
          store.appendChat(target.id, [body]);
          chats.answerQuestion(target.id, body.text);
          emit("chat:changed", target.id);
          return;
        }
        const agentId = chatAgent(third) ?? store.chatThread(target.id).agentId;
        if (!agentId) throw new Error("Choose an agent first.");
        if (!chats.supports(agentId)) {
          const name = terminalAgentCatalog.find((agent) => agent.id === agentId)?.name ?? agentId;
          store.appendChat(
            target.id,
            [
              body,
              {
                kind: "notice",
                text: `${name} cannot chat in Kairo yet, so this message was not delivered. Open it in a terminal instead.`,
              },
            ],
            agentId,
          );
          emit("chat:changed", target.id);
          return;
        }
        agentPath ??= await agents.path?.();
        claudePath ??= await agents.locate?.("claude");
        // Kairo's own commands for this agent (such as /plan) change a setting, not the agent's input.
        if (await chats.runLocal(target.id, target.directory, agentId, body.text)) return;
        await chats.send(target.id, target.directory, agentId, body.text);
        return;
      }
      case "chat:prepare": {
        if (typeof first !== "string") throw new Error("Choose a chat.");
        const target = workspace(first);
        const agentId = chatAgent(second) ?? store.chatThread(target.id).agentId;
        if (!agentId || !chats.supports(agentId)) return;
        agentPath ??= await agents.path?.();
        claudePath ??= await agents.locate?.("claude");
        chats.prepare(target.id, target.directory, agentId);
        return;
      }
      case "chat:config":
        if (typeof first !== "string" || typeof second !== "string" || typeof third !== "string")
          throw new Error("Choose a chat and a setting.");
        await chats.setConfig(first, second, third);
        return;
      case "chat:answer":
        if (typeof first !== "string" || typeof second !== "string")
          throw new Error("Choose a chat and a request.");
        chats.answer(first, second, typeof third === "string" ? third : undefined);
        return;
      case "chat:cancel":
        if (typeof first !== "string") throw new Error("Choose a chat.");
        orchestrator.cancelChild(first);
        await chats.cancel(first);
        return;
      case "settings:orchestrator":
        if (typeof first !== "boolean")
          throw new Error("Choose whether agent orchestration is on or off.");
        store.setOrchestratorEnabled(first);
        orchestrator.setEnabled(first);
        chats.reconnectOnNextMessage();
        emit("sessions:changed", undefined);
        return snapshot();
      case "chat:append": {
        if (typeof first !== "string" || !Array.isArray(second))
          throw new Error("Choose a chat and its messages.");
        store.appendChat(first, second.map(chatEvent), chatAgent(third));
        return chatView(first);
      }
      case "chat:import": {
        if (!first || typeof first !== "object") throw new Error("Choose chats to import.");
        for (const [id, thread] of Object.entries(first as Record<string, unknown>)) {
          const value = (thread ?? {}) as { agentId?: unknown; events?: unknown };
          if (!Array.isArray(value.events)) continue;
          store.importChat(id, {
            agentId: chatAgent(value.agentId),
            events: value.events.map((event) => ({
              ...chatEvent(event),
              id: "",
              createdAt: 0,
            })),
          });
        }
        return;
      }
      case "terminal:rename":
        if (typeof first !== "string" || typeof second !== "string")
          throw new Error("Choose a terminal and a name.");
        return terminals.rename(first, second);
      case "terminal:close":
        if (typeof first !== "string") throw new Error("Choose a terminal.");
        await terminals.closeTerminal(first);
        return;
      case "workspace:directory":
        return (await WorkspaceFiles.create(associatedWorkspace(first).directory)).directory(
          second,
        );
      case "workspace:snapshot":
        return (await WorkspaceFiles.create(associatedWorkspace(first).directory)).snapshot(second);
      case "workspace:search":
        return (await WorkspaceFiles.create(associatedWorkspace(first).directory)).search(second);
      case "workspace:review": {
        const target = associatedWorkspace(first);
        const scope = second === "task" ? "task" : "working";
        return workspaceReview(target.directory, scope, target.baseCommit);
      }
      case "workspace:diff": {
        const target = associatedWorkspace(first);
        if (typeof second !== "string") throw new Error("Choose a changed file.");
        const scope: ReviewScope = third === "task" ? "task" : "working";
        return changedFileReview(target.directory, second, scope, target.baseCommit);
      }
      case "workspace:details": {
        const target = associatedWorkspace(first);
        const summary = await gitSummary(target.directory, target.baseCommit);
        const hostName = hostname().replace(/\.local$/, "") || "local";
        const lineage: ChatLineageItem[] = [];
        for (const task of store.tasksOf(target.id)) {
          const child = store.workspace(task.childChatId);
          const live = chats.status(task.childChatId);
          const status: ChatLineageItem["status"] =
            live?.state === "working" || live?.state === "stalled"
              ? "running"
              : live?.state === "needs_you"
                ? "waiting"
                : live?.state === "failed"
                  ? "failed"
                  : task.status === "queued"
                    ? "running"
                    : task.status;
          lineage.push({
            id: `task:${task.id}`,
            kind: "task",
            title: child?.name || task.title,
            ...(task.role ? { role: task.role } : {}),
            agentId: store.chatThread(task.childChatId).agentId,
            status,
            chatId: task.childChatId,
            createdAt: task.createdAt,
            ...(task.finishedAt ? { finishedAt: task.finishedAt } : {}),
          });
        }
        const liveTerminals = terminals.list(target.id);
        for (const item of [...store.list(), ...store.list(true)].filter(
          (session) => session.workspaceId === target.id,
        )) {
          const term = liveTerminals.find((t) => t.sessionId === item.id);
          const status: ChatLineageItem["status"] =
            term?.state === "running"
              ? term.activity === "waiting"
                ? "waiting"
                : term.activity === "working"
                  ? "running"
                  : "idle"
              : term?.state === "exited" && term.exitCode
                ? "failed"
                : sessionErrors[item.id]
                  ? "failed"
                  : item.archivedAt
                    ? "completed"
                    : "idle";
          lineage.push({
            id: `session:${item.id}`,
            kind: "session",
            title: item.title,
            agentId: item.agentId,
            status,
            sessionId: item.id,
            createdAt: item.createdAt,
          });
        }
        const chatSummary = store.chatSummaries().find((entry) => entry.workspaceId === target.id);
        const threadLive = chats.status(target.id);
        for (const agentId of chatSummary?.agentIds ?? []) {
          const isCurrent = agentId === chatSummary?.agentId;
          const status: ChatLineageItem["status"] =
            isCurrent && threadLive
              ? threadLive.state === "working" || threadLive.state === "stalled"
                ? "running"
                : threadLive.state === "needs_you"
                  ? "waiting"
                  : threadLive.state === "failed"
                    ? "failed"
                    : "idle"
              : "completed";
          const agentName =
            terminalAgentCatalog.find((agent) => agent.id === agentId)?.name ?? agentId;
          lineage.push({
            id: `agent:${agentId}`,
            kind: "agent",
            title: agentName,
            agentId,
            status,
            createdAt: chatSummary?.lastAt ?? target.createdAt,
          });
        }
        const details: WorkspaceDetails = {
          hostId: target.hostId ?? "local",
          hostName,
          ...summary,
          lineage,
        };
        return details;
      }
      case "workspace:switch-branch": {
        const target = associatedWorkspace(first);
        if (typeof second !== "string") throw new Error("Choose a branch.");
        const targetRoot = await git.executionRoot(target.directory);
        // Switching branches mutates the working tree for every chat sharing this folder, so
        // refuse while any sibling chat in the same checkout is actively working.
        const siblings = store
          .workspaces()
          .filter((item) => !item.removedAt && !item.archivedAt && item.id !== target.id);
        for (const sibling of siblings) {
          let siblingRoot: string;
          try {
            siblingRoot = await git.executionRoot(sibling.directory);
          } catch {
            continue;
          }
          if (siblingRoot !== targetRoot) continue;
          const chatState = chats.status(sibling.id)?.state;
          const busyChat =
            chatState === "working" || chatState === "stalled" || chatState === "needs_you";
          const busyTerminal = terminals
            .list(sibling.id)
            .some(
              (term) =>
                term.state === "running" &&
                (term.activity === "working" || term.activity === "waiting"),
            );
          if (busyChat || busyTerminal || lifecycle.busy(sibling.id))
            throw new Error("Cannot switch branches while another chat in this folder is working.");
        }
        await gitActions.switchBranch(target.directory, second, third === true);
        // Refresh every live chat sharing this checkout so their branch badges stay in sync.
        for (const item of store
          .workspaces()
          .filter((chat) => !chat.removedAt && !chat.archivedAt)) {
          try {
            if ((await git.executionRoot(item.directory)) === targetRoot)
              await refreshWorkspace(item.id);
          } catch {}
        }
        emit("sessions:changed", undefined);
        return snapshot();
      }
      case "workspace:commit": {
        const target = associatedWorkspace(first);
        if (typeof second !== "string") throw new Error("Enter a commit message.");
        const result = await gitActions.commit(target.directory, second);
        await refreshWorkspace(target.id);
        emit("sessions:changed", undefined);
        return result;
      }
      case "workspace:push": {
        const target = associatedWorkspace(first);
        return gitActions.push(target.directory);
      }
      case "workspace:create-pr": {
        const target = associatedWorkspace(first);
        const input =
          second && typeof second === "object"
            ? (second as { title?: string; body?: string; draft?: boolean })
            : undefined;
        return gitActions.createPullRequest(target.directory, input);
      }
      case "workspace:cursor-path": {
        const target = associatedWorkspace(first);
        if (second === undefined || second === "") return realpath(target.directory);
        if (typeof second !== "string") throw new Error("Choose a file.");
        await (await WorkspaceFiles.create(target.directory)).snapshot(second);
        return realpath(resolve(target.directory, second));
      }
      default:
        throw new Error("Unsupported terminal desktop request.");
    }
  }
  async function dispatch(request: TerminalDesktopRequest): Promise<unknown> {
    if (request.method === "shutdown") {
      await close();
      return;
    }
    if (closed) throw new Error("Kairo is shutting down.");
    await ready;
    if (closed) throw new Error("Kairo is shutting down.");
    const pending = handle(request);
    mutations.add(pending);
    try {
      return await pending;
    } finally {
      mutations.delete(pending);
    }
  }
  return { ready, dispatch, close };
}

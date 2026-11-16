import { randomBytes, randomUUID } from "node:crypto";
import type { ChatEvent } from "../../domain/chat.js";
import {
  finishedStatuses,
  type ChatTask,
  type DelegatedTask,
  type TaskStatus,
} from "../../domain/delegation.js";
import type { TaskWorkspace } from "../../domain/task-workspace.js";
import type { AcpChats, TurnOutcome } from "../acp/acp-chats.js";
import type { AcpMcpServer } from "../acp/acp-session.js";
import { McpServer, type McpScope, type McpTool } from "./mcp-server.js";

/** Children running at once; more wait their turn, one process each costs real memory. */
const MAX_CHILDREN = 4;
const DEFAULT_WAIT_MS = 120_000;
const MAX_WAIT_MS = 600_000;
/** A token that goes unused this long, or lives this long, stops working. */
const IDLE_MS = 12 * 3_600_000;
const LIFETIME_MS = 24 * 3_600_000;
const ROLES = ["implementation", "research", "review", "test", "general"] as const;
const SUMMARY_LIMIT = 4000;

export type OrchestratorStore = {
  workspace(id: string): TaskWorkspace | undefined;
  chatThread(id: string): { agentId?: string; events: ChatEvent[] };
  appendChat(id: string, events: Omit<ChatEvent, "id" | "createdAt">[], agentId?: string): unknown;
  saveChatConfig(id: string, config: Record<string, string>): void;
  createTask(task: Omit<DelegatedTask, "createdAt">): DelegatedTask;
  task(id: string): DelegatedTask | undefined;
  taskByRequest(parentChatId: string, requestId: string): DelegatedTask | undefined;
  taskByChild(childChatId: string): DelegatedTask | undefined;
  tasksOf(parentChatId: string): DelegatedTask[];
  updateTask(
    id: string,
    changes: { status?: TaskStatus; summary?: string; finishedAt?: number },
  ): void;
};

type Plan = { agentId: string; prompt: string; permissions: string; directory: string };

/**
 * Lets an orchestrator chat hand work to child chats. It runs a small MCP server (tools the agent
 * calls) and keeps each task's status in step with its child chat. Children get no tools of their
 * own, so delegation never nests.
 */
export class Orchestrator {
  private readonly tokens = new Map<string, { chatId: string; created: number; used: number }>();
  private readonly plans = new Map<string, Plan>();
  private readonly queue: string[] = [];
  private readonly active = new Map<string, string>();
  private readonly waiters = new Set<() => void>();
  private readonly server: McpServer;

  constructor(
    private readonly deps: {
      store: OrchestratorStore;
      chats(): AcpChats;
      /**
       * Makes the chat a task runs in and says which folder its agent works in: an isolated
       * worktree, or the parent's own folder. `isolation` is what the caller asked for, if anything.
       */
      createChild(
        parent: TaskWorkspace,
        title: string,
        isolation?: "worktree" | "shared",
      ): Promise<{ id: string; directory: string }> | { id: string; directory: string };
      agents(): Promise<{ id: string; name: string; installed: boolean }[]>;
      changed(chatId: string): void;
      maxChildren?: number;
      /** Off unless asked for: agents are only given the tool server when this is true. */
      enabled?: boolean;
    },
  ) {
    this.server = new McpServer(this.tools(), (token) => this.authenticate(token));
  }

  /** The tool server for one chat's agent session, or none for a chat that may not delegate. */
  async open(chatId: string): Promise<AcpMcpServer[]> {
    if (!this.deps.enabled) return [];
    // Any workspace's chat may orchestrate, but a task's own chat may not (no nested delegation).
    const chat = this.deps.store.workspace(chatId);
    if (!chat || chat.parentChatId) return [];
    const url = await this.server.listen();
    const token = randomBytes(32).toString("base64url");
    const now = Date.now();
    this.tokens.set(token, { chatId, created: now, used: now });
    return [{ name: "kairo", url, headers: { Authorization: `Bearer ${token}` } }];
  }

  /** The agent session ended; its token stops working. */
  closeSession(chatId: string): void {
    for (const [token, entry] of this.tokens)
      if (entry.chatId === chatId) this.tokens.delete(token);
  }

  close(): void {
    this.tokens.clear();
    this.server.close();
    this.waiters.clear();
  }

  private authenticate(token: string): McpScope | undefined {
    const entry = this.tokens.get(token);
    if (!entry) return undefined;
    const now = Date.now();
    if (now - entry.used > IDLE_MS || now - entry.created > LIFETIME_MS) {
      this.tokens.delete(token);
      return undefined;
    }
    entry.used = now;
    return { chatId: entry.chatId };
  }

  /** The parent's tasks as its chat shows them. */
  tasksFor(parentChatId: string): ChatTask[] {
    return this.deps.store.tasksOf(parentChatId).map((task) => {
      const pending = this.deps.chats().pending(task.childChatId);
      return {
        id: task.id,
        childChatId: task.childChatId,
        title: task.title,
        role: task.role,
        status: task.status,
        summary: task.summary,
        pending: task.status === "waiting" ? pending : undefined,
      };
    });
  }

  /** A chat changed; if a running task's child asks for approval, or stops asking, say so. */
  onChange(chatId: string): void {
    const taskId = this.active.get(chatId);
    const task = taskId ? this.deps.store.task(taskId) : undefined;
    if (!task || (task.status !== "running" && task.status !== "waiting")) return;
    const status: TaskStatus = this.deps.chats().pending(chatId) ? "waiting" : "running";
    if (status === task.status) return;
    this.deps.store.updateTask(task.id, { status });
    this.deps.changed(task.parentChatId);
    this.wake();
  }

  /** A message to a chat has ended; if it was a task's first turn, the task is over. */
  finished(chatId: string, outcome: TurnOutcome): void {
    const task = this.deps.store.taskByChild(chatId);
    if (!task || finishedStatuses.includes(task.status)) return;
    const replies = this.deps.store.chatThread(chatId).events.filter((e) => e.kind === "agent");
    const summary = clip(replies.at(-1)?.text ?? outcome.error);
    this.settle(task, outcome.status, summary);
  }

  private settle(task: DelegatedTask, status: TaskStatus, summary?: string): void {
    this.deps.store.updateTask(task.id, { status, summary, finishedAt: Date.now() });
    this.active.delete(task.childChatId);
    this.plans.delete(task.id);
    const queued = this.queue.indexOf(task.id);
    if (queued >= 0) this.queue.splice(queued, 1);
    this.deps.store.appendChat(task.parentChatId, [
      { kind: "notice", text: `Task "${task.title}" ${status}.` },
    ]);
    this.deps.changed(task.parentChatId);
    this.wake();
    this.pump();
  }

  private wake(): void {
    for (const check of [...this.waiters]) check();
  }

  /** Starts queued tasks while there is room. */
  private pump(): void {
    const limit = this.deps.maxChildren ?? MAX_CHILDREN;
    while (this.active.size < limit && this.queue.length) {
      const task = this.deps.store.task(this.queue.shift()!);
      const plan = task && this.plans.get(task.id);
      if (task && plan) this.begin(task, plan);
    }
  }

  private begin(task: DelegatedTask, plan: Plan): void {
    this.deps.store.updateTask(task.id, { status: "running" });
    this.active.set(task.childChatId, task.id);
    this.deps.changed(task.parentChatId);
    const chats = this.deps.chats();
    void (async () => {
      if (plan.permissions === "auto-accept-edits") {
        // Only agents with an accept-edits mode can do this; the others keep asking.
        const switched = await chats
          .runLocal(task.childChatId, plan.directory, plan.agentId, "/accept-edits")
          .catch(() => false);
        if (!switched)
          this.deps.store.appendChat(task.childChatId, [
            {
              kind: "notice",
              text: "This agent has no accept-edits mode, so it will ask before editing.",
              agentId: plan.agentId,
            },
          ]);
      }
      await chats.send(task.childChatId, plan.directory, plan.agentId, plan.prompt);
    })().catch((error: unknown) => {
      const current = this.deps.store.task(task.id);
      if (current && !finishedStatuses.includes(current.status))
        this.settle(current, "failed", error instanceof Error ? error.message : String(error));
    });
  }

  private snapshot(taskId: string, waitTimedOut?: boolean) {
    const task = this.deps.store.task(taskId)!;
    const pending =
      task.status === "waiting" ? this.deps.chats().pending(task.childChatId) : undefined;
    return {
      taskId: task.id,
      title: task.title,
      role: task.role,
      status: task.status,
      summary: task.summary,
      // Only the user can answer a child's approval request; the agent should say so.
      hasPendingApproval: !!pending,
      pendingApproval: pending ? { title: pending.title } : undefined,
      ...(waitTimedOut === undefined ? {} : { waitTimedOut }),
    };
  }

  /** Waits until the task is over, needs the user, or the time is up; a timeout leaves it running. */
  private waitFor(taskId: string, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      const done = (timedOut: boolean) => {
        clearTimeout(timer);
        this.waiters.delete(check);
        signal.removeEventListener("abort", onAbort);
        resolve(timedOut);
      };
      const check = () => {
        const task = this.deps.store.task(taskId);
        if (!task || finishedStatuses.includes(task.status) || task.status === "waiting")
          done(false);
      };
      const onAbort = () => done(false);
      const timer = setTimeout(() => done(true), timeoutMs);
      signal.addEventListener("abort", onAbort, { once: true });
      this.waiters.add(check);
      check();
    });
  }

  private owned(scope: McpScope, args: Record<string, unknown>): DelegatedTask {
    const task = typeof args.taskId === "string" ? this.deps.store.task(args.taskId) : undefined;
    if (!task || task.parentChatId !== scope.chatId) throw new Error("No such task in this chat.");
    return task;
  }

  private async delegate(scope: McpScope, args: Record<string, unknown>, signal: AbortSignal) {
    const { store } = this.deps;
    const parent = store.workspace(scope.chatId);
    if (!parent || parent.parentChatId) throw new Error("This chat cannot delegate.");
    const requestId = optional(args.clientRequestId, "clientRequestId", 128);
    const wait = args.mode === "wait";
    const timeout = Math.min(
      typeof args.timeoutMs === "number" && args.timeoutMs > 0 ? args.timeoutMs : DEFAULT_WAIT_MS,
      MAX_WAIT_MS,
    );
    // A request that is sent again finds the task it already made instead of starting a second.
    const existing = requestId ? store.taskByRequest(parent.id, requestId) : undefined;
    let taskId = existing?.id;
    if (!taskId) {
      const text = required(args.task, "task", 20_000);
      const agentId = optional(args.agent, "agent", 64) ?? store.chatThread(parent.id).agentId;
      const available = (await this.deps.agents()).find((agent) => agent.id === agentId);
      if (!agentId || !available?.installed || !this.deps.chats().supports(agentId))
        throw new Error(
          `${agentId ?? "No agent"} is not available. Call orchestrator_capabilities to see which agents can take tasks.`,
        );
      const role = optional(args.role, "role", 32);
      if (role && !(ROLES as readonly string[]).includes(role))
        throw new Error(`role must be one of: ${ROLES.join(", ")}.`);
      const permissions = optional(args.permissions, "permissions", 32) ?? "approval-required";
      if (!["approval-required", "auto-accept-edits"].includes(permissions))
        throw new Error("permissions must be approval-required or auto-accept-edits.");
      const title = optional(args.title, "title", 80) ?? clip(text.split("\n")[0]!, 60)!;
      const asked = optional(args.isolation, "isolation", 16);
      if (asked && asked !== "worktree" && asked !== "shared")
        throw new Error("isolation must be worktree or shared.");
      const isolation = asked as "worktree" | "shared" | undefined;
      const child = await this.deps.createChild(parent, title, isolation);
      // Chosen like the user would in the chat: applied when the child's agent starts, using the
      // agent's own value names (for Claude, "haiku" or "sonnet"; "low" or "high" for effort).
      const chosen: Record<string, string> = {};
      const model = optional(args.model, "model", 64);
      const effort = optional(args.effort, "effort", 64);
      if (model) chosen.model = model;
      if (effort) chosen.effort = effort;
      if (Object.keys(chosen).length) store.saveChatConfig(child.id, chosen);
      const task = store.createTask({
        id: randomUUID(),
        parentChatId: parent.id,
        childChatId: child.id,
        role,
        title,
        status: "queued",
        requestId,
        workDirectory: child.directory,
      });
      taskId = task.id;
      // The child sees only the task (and its role), never the parent's conversation.
      this.plans.set(task.id, {
        agentId,
        permissions,
        directory: child.directory,
        prompt: role ? `You are acting as a ${role} agent for this task.\n\n${text}` : text,
      });
      this.queue.push(task.id);
      this.deps.changed(parent.id);
      this.pump();
    }
    if (!wait) return this.snapshot(taskId);
    return this.snapshot(taskId, await this.waitFor(taskId, timeout, signal));
  }

  private tools(): McpTool[] {
    return [
      {
        name: "delegate_task",
        description:
          'Hand a self-contained task to a new child chat that runs on its own, and return its status. The child sees only the task text (not this conversation), so include everything it needs. Use mode "wait" to block until it finishes, needs the user, or the timeout passes (a timeout does not stop it); use "async" (default) to carry on and check later with task_status. Only delegate when the user asked for work to be split up.',
        inputSchema: {
          type: "object",
          properties: {
            task: { type: "string", description: "What the child should do, in full." },
            agent: { type: "string", description: "Agent id from orchestrator_capabilities." },
            title: { type: "string" },
            role: { type: "string", enum: [...ROLES] },
            mode: { type: "string", enum: ["async", "wait"] },
            timeoutMs: { type: "number", description: "Longest wait in mode wait (max 600000)." },
            permissions: { type: "string", enum: ["approval-required", "auto-accept-edits"] },
            isolation: {
              type: "string",
              enum: ["worktree", "shared"],
              description:
                "worktree: the child works in its own Git worktree and branch, so parallel children cannot overwrite each other (the default inside a Git project). shared: it works in this chat's own folder.",
            },
            model: {
              type: "string",
              description:
                "The child's model, in the agent's own names (Claude: haiku, sonnet, opus). Omit for the agent's default; an unknown value is ignored.",
            },
            effort: {
              type: "string",
              description:
                "The child's effort level where the agent has one (Claude: low, medium, high). Omit for the default.",
            },
            clientRequestId: {
              type: "string",
              description: "Your own key; sending the same key again returns the same task.",
            },
          },
          required: ["task"],
        },
        handler: (scope, args, signal) => this.delegate(scope, args, signal),
      },
      {
        name: "task_status",
        description:
          "Status of a delegated task. With wait: true it blocks like delegate_task's wait mode. If hasPendingApproval is true the child needs the user to approve something; tell the user, who can answer in the task card.",
        inputSchema: {
          type: "object",
          properties: {
            taskId: { type: "string" },
            wait: { type: "boolean" },
            timeoutMs: { type: "number" },
          },
          required: ["taskId"],
        },
        handler: async (scope, args, signal) => {
          const task = this.owned(scope, args);
          if (args.wait !== true) return this.snapshot(task.id);
          const timeout = Math.min(
            typeof args.timeoutMs === "number" && args.timeoutMs > 0
              ? args.timeoutMs
              : DEFAULT_WAIT_MS,
            MAX_WAIT_MS,
          );
          return this.snapshot(task.id, await this.waitFor(task.id, timeout, signal));
        },
      },
      {
        name: "task_cancel",
        description: "Stop a delegated task.",
        inputSchema: {
          type: "object",
          properties: { taskId: { type: "string" } },
          required: ["taskId"],
        },
        handler: async (scope, args) => {
          const task = this.owned(scope, args);
          if (task.status === "queued") this.settle(task, "cancelled");
          else if (!finishedStatuses.includes(task.status))
            await this.deps.chats().cancel(task.childChatId);
          return this.snapshot(task.id);
        },
      },
      {
        name: "orchestrator_capabilities",
        description: "Which agents can take delegated tasks, and the limits that apply.",
        inputSchema: { type: "object", properties: {} },
        handler: async (scope) => {
          const chats = this.deps.chats();
          const agents = (await this.deps.agents())
            .filter((agent) => chats.supports(agent.id))
            .map((agent) => ({ id: agent.id, name: agent.name, available: agent.installed }));
          return {
            agents,
            defaultAgent: this.deps.store.chatThread(scope.chatId).agentId,
            roles: ROLES,
            maxConcurrentChildren: this.deps.maxChildren ?? MAX_CHILDREN,
          };
        },
      },
      {
        name: "ask_user",
        description:
          "Ask the user a question and wait for the answer. Use it for decisions only the user can make; do not use it for things you can find out yourself.",
        inputSchema: {
          type: "object",
          properties: {
            question: { type: "string" },
            options: {
              type: "array",
              items: { type: "string" },
              description: "Suggested answers.",
            },
          },
          required: ["question"],
        },
        handler: async (scope, args, signal) => {
          const question = required(args.question, "question", 2000);
          const options = Array.isArray(args.options)
            ? args.options.filter((item): item is string => typeof item === "string").slice(0, 8)
            : undefined;
          this.deps.store.appendChat(scope.chatId, [
            { kind: "notice", text: `The agent asks: ${question}` },
          ]);
          return { answer: await this.deps.chats().ask(scope.chatId, question, options, signal) };
        },
      },
    ];
  }
}

function required(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required.`);
  if (value.length > max) throw new Error(`${name} is too long.`);
  return value.trim();
}

function optional(value: unknown, name: string, max: number): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return required(value, name, max);
}

function clip(text: string | undefined, limit = SUMMARY_LIMIT): string | undefined {
  if (text === undefined) return undefined;
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

import { randomBytes, randomUUID } from "node:crypto";
import type { ChatConfigOption, ChatEvent } from "../../domain/chat.js";
import {
  finishedStatuses,
  type ChatTask,
  type DelegatedTask,
  type TaskStatus,
} from "../../domain/delegation.js";
import { splitModels } from "../../domain/models.js";
import type { TaskWorkspace } from "../../domain/task-workspace.js";
import type { AcpChats, TurnOutcome } from "../acp/acp-chats.js";
import type { AcpMcpServer } from "../acp/acp-session.js";
import { workspaceDiffStats, type WorkspaceDiffStats } from "../tools/workspace-review.js";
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
  agentConfig?(agentId: string): ChatConfigOption[] | undefined;
  createTask(task: Omit<DelegatedTask, "createdAt">): DelegatedTask;
  task(id: string): DelegatedTask | undefined;
  taskByRequest(parentChatId: string, requestId: string): DelegatedTask | undefined;
  taskByChild(childChatId: string): DelegatedTask | undefined;
  tasksOf(parentChatId: string): DelegatedTask[];
  updateTask(
    id: string,
    changes: { status?: TaskStatus; summary?: string; finishedAt?: number | null },
  ): void;
};

type Plan = {
  agentId: string;
  prompt: string;
  permissions: string;
  directory: string;
  followUp?: boolean;
};

type WakeEvent =
  | { kind: "finished"; taskId: string; title: string; status: TaskStatus; summary?: string }
  | { kind: "waiting"; taskId: string; title: string; approvalTitle: string };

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
  private readonly waiters = new Set<{ taskId: string; check(): void }>();
  /** Tasks cancelled via `task_cancel`, so the parent is not woken for its own cancel. */
  private readonly cancelling = new Set<string>();
  /** Tasks being interrupted by `task_send(interrupt: true)` to pivot immediately. */
  private readonly steering = new Set<string>();
  /** Queued follow-up messages for a running or queued child task. */
  private readonly followUps = new Map<string, string[]>();
  /** Unseen async child updates waiting to wake each parent chat when it is idle. */
  private readonly pendingWakes = new Map<string, Map<string, WakeEvent>>();
  private readonly server: McpServer;
  private enabled: boolean;
  private closed = false;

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
      diffStats?: (
        directory: string,
        baseCommit?: string,
      ) => Promise<WorkspaceDiffStats | undefined>;
      maxChildren?: number;
      /** Off unless asked for: agents are only given the tool server when this is true. */
      enabled?: boolean;
    },
  ) {
    this.enabled = !!deps.enabled;
    this.server = new McpServer(this.tools(), (token) => this.authenticate(token));
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  /** Cancels a child task when the user stops its chat directly (including queued tasks). */
  cancelChild(childChatId: string): void {
    const task = this.deps.store.taskByChild(childChatId);
    if (!task || finishedStatuses.includes(task.status)) return;
    this.followUps.delete(task.id);
    this.steering.delete(task.id);
    if (task.status === "queued") this.settle(task, "cancelled");
  }

  /** The tool server for one chat's agent session, or none for a chat that may not delegate. */
  async open(chatId: string): Promise<AcpMcpServer[]> {
    if (!this.enabled) return [];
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
    this.pendingWakes.delete(chatId);
  }

  close(): void {
    this.closed = true;
    this.tokens.clear();
    this.pendingWakes.clear();
    this.followUps.clear();
    this.steering.clear();
    this.cancelling.clear();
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

  private hasSession(chatId: string): boolean {
    for (const entry of this.tokens.values()) if (entry.chatId === chatId) return true;
    return false;
  }

  private isWaiting(taskId: string): boolean {
    for (const waiter of this.waiters) if (waiter.taskId === taskId) return true;
    return false;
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
    if (task && (task.status === "running" || task.status === "waiting")) {
      const pending = this.deps.chats().pending(chatId);
      const status: TaskStatus = pending ? "waiting" : "running";
      if (status !== task.status) {
        this.deps.store.updateTask(task.id, { status });
        this.deps.changed(task.parentChatId);
        const awaited = this.isWaiting(task.id);
        this.wake();
        if (status === "waiting" && pending && !awaited) {
          this.queueWake(task.parentChatId, {
            kind: "waiting",
            taskId: task.id,
            title: task.title,
            approvalTitle: pending.title,
          });
        } else if (status === "running") {
          this.clearPendingWake(task.parentChatId, task.id, "waiting");
        }
      }
      return;
    }
    // If a parent chat just finished answering a question or became idle, deliver queued updates.
    if (this.pendingWakes.get(chatId)?.size) this.tryWakeParent(chatId);
  }

  /** A message to a chat has ended; settle a child task (or run its next follow-up), or wake a parent. */
  finished(chatId: string, outcome: TurnOutcome): void {
    const task = this.deps.store.taskByChild(chatId);
    if (task && !finishedStatuses.includes(task.status)) {
      const wasSteering = this.steering.delete(task.id);
      const queued = this.followUps.get(task.id);
      if (queued?.length && (wasSteering || outcome.status === "completed")) {
        const nextMessage = queued.shift()!;
        if (!queued.length) this.followUps.delete(task.id);
        this.sendTurn(task, nextMessage);
        return;
      }
      this.followUps.delete(task.id);
      const replies = this.deps.store.chatThread(chatId).events.filter((e) => e.kind === "agent");
      const summary = clip(replies.at(-1)?.text ?? outcome.error);
      this.settle(task, outcome.status, summary);
      return;
    }
    if (this.pendingWakes.has(chatId)) {
      if (outcome.status === "completed") this.tryWakeParent(chatId);
      else this.pendingWakes.delete(chatId);
    }
  }

  private settle(task: DelegatedTask, status: TaskStatus, summary?: string): void {
    this.deps.store.updateTask(task.id, { status, summary, finishedAt: Date.now() });
    this.active.delete(task.childChatId);
    this.plans.delete(task.id);
    this.followUps.delete(task.id);
    this.steering.delete(task.id);
    const queued = this.queue.indexOf(task.id);
    if (queued >= 0) this.queue.splice(queued, 1);
    const selfCancelled = this.cancelling.delete(task.id);
    const awaited = this.isWaiting(task.id);
    this.deps.store.appendChat(task.parentChatId, [
      { kind: "notice", text: `Task "${task.title}" ${status}.` },
    ]);
    this.deps.changed(task.parentChatId);
    this.wake();
    if (selfCancelled || awaited) this.clearPendingWake(task.parentChatId, task.id);
    else
      this.queueWake(task.parentChatId, {
        kind: "finished",
        taskId: task.id,
        title: task.title,
        status,
        summary,
      });
    this.pump();
  }

  private queueWake(parentChatId: string, event: WakeEvent): void {
    let bucket = this.pendingWakes.get(parentChatId);
    if (!bucket) {
      bucket = new Map();
      this.pendingWakes.set(parentChatId, bucket);
    }
    bucket.set(event.taskId, event);
    this.tryWakeParent(parentChatId);
  }

  private clearPendingWake(parentChatId: string, taskId: string, kind?: WakeEvent["kind"]): void {
    const bucket = this.pendingWakes.get(parentChatId);
    if (!bucket) return;
    const existing = bucket.get(taskId);
    if (!existing || (kind && existing.kind !== kind)) return;
    bucket.delete(taskId);
    if (!bucket.size) this.pendingWakes.delete(parentChatId);
  }

  /** Wakes an idle parent chat with any queued async child updates. */
  private tryWakeParent(parentChatId: string): void {
    if (this.closed) return;
    const bucket = this.pendingWakes.get(parentChatId);
    if (!bucket?.size) return;
    const parent = this.deps.store.workspace(parentChatId);
    if (!parent || parent.removedAt || parent.archivedAt || !this.hasSession(parentChatId)) {
      this.pendingWakes.delete(parentChatId);
      return;
    }
    const chats = this.deps.chats();
    if (chats.live(parentChatId)?.busy || chats.asking(parentChatId)) return;
    const agentId = this.deps.store.chatThread(parentChatId).agentId;
    if (!agentId || !chats.supports(agentId)) {
      this.pendingWakes.delete(parentChatId);
      return;
    }
    const batch = [...bucket.values()];
    this.pendingWakes.delete(parentChatId);
    void chats
      .send(parentChatId, parent.directory, agentId, formatWakePrompt(batch), { record: false })
      .catch(() => {});
  }

  private wake(): void {
    for (const waiter of [...this.waiters]) waiter.check();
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
      if (plan.permissions === "auto-accept-edits" && !plan.followUp) {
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
      if (this.cancelling.has(task.id)) {
        const current = this.deps.store.task(task.id);
        if (current && !finishedStatuses.includes(current.status))
          this.settle(current, "cancelled");
        return;
      }
      let prompt = plan.prompt;
      if (this.steering.delete(task.id)) {
        const queued = this.followUps.get(task.id);
        const steered = queued?.shift();
        if (queued && !queued.length) this.followUps.delete(task.id);
        if (steered) prompt = steered;
      }
      await chats.send(task.childChatId, plan.directory, plan.agentId, prompt);
    })().catch((error: unknown) => {
      const current = this.deps.store.task(task.id);
      if (current && !finishedStatuses.includes(current.status))
        this.settle(current, "failed", error instanceof Error ? error.message : String(error));
    });
  }

  /** Dispatches a queued or steering follow-up turn on an already-active child task. */
  private sendTurn(task: DelegatedTask, message: string): void {
    const agentId =
      this.deps.store.chatThread(task.childChatId).agentId ??
      this.deps.store.chatThread(task.parentChatId).agentId;
    if (!agentId) {
      this.settle(task, "failed", "No agent is selected for this task.");
      return;
    }
    this.deps.store.updateTask(task.id, { status: "running" });
    this.active.set(task.childChatId, task.id);
    this.deps.changed(task.parentChatId);
    void this.deps
      .chats()
      .send(task.childChatId, task.workDirectory, agentId, message)
      .catch((error: unknown) => {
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

  private async snapshotWithDiff(taskId: string, waitTimedOut?: boolean) {
    const base = this.snapshot(taskId, waitTimedOut);
    const task = this.deps.store.task(taskId);
    if (!task) return base;
    const child = this.deps.store.workspace(task.childChatId);
    const diff = await (this.deps.diffStats ?? workspaceDiffStats)(
      task.workDirectory,
      child?.baseCommit,
    ).catch(() => undefined);
    return diff ? { ...base, diff } : base;
  }

  /** Waits until the task is over, needs the user, or the time is up; a timeout leaves it running. */
  private waitFor(taskId: string, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      const done = (timedOut: boolean) => {
        clearTimeout(timer);
        this.waiters.delete(waiter);
        signal.removeEventListener("abort", onAbort);
        resolve(timedOut);
      };
      const check = () => {
        const task = this.deps.store.task(taskId);
        if (!task || finishedStatuses.includes(task.status) || task.status === "waiting")
          done(false);
      };
      const waiter = { taskId, check };
      const onAbort = () => done(false);
      const timer = setTimeout(() => done(true), timeoutMs);
      signal.addEventListener("abort", onAbort, { once: true });
      this.waiters.add(waiter);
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
      // agent's own config option ids and value names (an unknown value is ignored).
      const agentConfig = this.deps.chats().agentConfig(agentId) ?? store.agentConfig?.(agentId);
      const modelId = agentConfig?.find((item) => item.category === "model")?.id ?? "model";
      const effortId =
        agentConfig?.find((item) => item.category === "thought_level")?.id ?? "effort";
      const chosen: Record<string, string> = {};
      const model = optional(args.model, "model", 64);
      const effort = optional(args.effort, "effort", 64);
      if (model) chosen[modelId] = model;
      if (effort) chosen[effortId] = effort;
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
    const timedOut = await this.waitFor(taskId, timeout, signal);
    this.clearPendingWake(parent.id, taskId);
    return this.snapshotWithDiff(taskId, timedOut);
  }

  private async sendToTask(scope: McpScope, args: Record<string, unknown>, signal: AbortSignal) {
    const { store } = this.deps;
    const task = this.owned(scope, args);
    const message = required(args.message, "message", 20_000);
    const interrupt = args.interrupt === true;
    const wait = args.wait === true;
    const timeout = Math.min(
      typeof args.timeoutMs === "number" && args.timeoutMs > 0 ? args.timeoutMs : DEFAULT_WAIT_MS,
      MAX_WAIT_MS,
    );
    const child = store.workspace(task.childChatId);
    if (!child || child.removedAt || child.archivedAt)
      throw new Error("That task's chat is no longer available.");
    this.clearPendingWake(scope.chatId, task.id);

    if (task.status === "queued") {
      if (interrupt) {
        const plan = this.plans.get(task.id);
        if (plan) {
          plan.prompt = task.role
            ? `You are acting as a ${task.role} agent for this task.\n\n${message}`
            : message;
        }
        this.followUps.delete(task.id);
      } else {
        const list = this.followUps.get(task.id) ?? [];
        list.push(message);
        this.followUps.set(task.id, list);
      }
    } else if (task.status === "running" || task.status === "waiting") {
      if (interrupt) {
        this.followUps.set(task.id, [message]);
        this.steering.add(task.id);
        if (task.status === "waiting") {
          store.updateTask(task.id, { status: "running" });
          this.deps.changed(task.parentChatId);
        }
        await this.deps.chats().cancel(task.childChatId);
      } else {
        const list = this.followUps.get(task.id) ?? [];
        list.push(message);
        this.followUps.set(task.id, list);
      }
    } else {
      const agentId =
        store.chatThread(task.childChatId).agentId ?? store.chatThread(task.parentChatId).agentId;
      const available = (await this.deps.agents()).find((agent) => agent.id === agentId);
      if (!agentId || !available?.installed || !this.deps.chats().supports(agentId))
        throw new Error(
          `${agentId ?? "No agent"} is not available. Call orchestrator_capabilities to see which agents can take tasks.`,
        );
      store.updateTask(task.id, { status: "queued", finishedAt: null });
      this.plans.set(task.id, {
        agentId,
        permissions: "approval-required",
        directory: task.workDirectory,
        prompt: message,
        followUp: true,
      });
      this.queue.push(task.id);
      this.deps.changed(task.parentChatId);
      this.pump();
    }

    if (!wait) return this.snapshot(task.id);
    const timedOut = await this.waitFor(task.id, timeout, signal);
    this.clearPendingWake(scope.chatId, task.id);
    return this.snapshotWithDiff(task.id, timedOut);
  }

  private tools(): McpTool[] {
    return [
      {
        name: "delegate_task",
        description:
          'Hand a self-contained task to a new child chat that runs on its own, and return its status. The child sees only the task text (not this conversation), so include everything it needs. Use mode "wait" to block until it finishes, needs the user, or the timeout passes (a timeout does not stop it); use "async" (default) to carry on — Kairo will automatically notify you when the child finishes or needs approval, so you do not need to poll. Only delegate when the user asked for work to be split up.',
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
                "The child's model, in the agent's own names (see orchestrator_capabilities). Omit for the agent's default; an unknown value is ignored.",
            },
            effort: {
              type: "string",
              description:
                "The child's effort level where the agent has one (see orchestrator_capabilities). Omit for the default.",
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
          "Status, summary, and Git diff stats of a delegated task. With wait: true it blocks like delegate_task's wait mode. If hasPendingApproval is true the child needs the user to approve something; tell the user, who can answer in the task card.",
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
          if (args.wait !== true) {
            this.clearPendingWake(scope.chatId, task.id);
            return this.snapshotWithDiff(task.id);
          }
          const timeout = Math.min(
            typeof args.timeoutMs === "number" && args.timeoutMs > 0
              ? args.timeoutMs
              : DEFAULT_WAIT_MS,
            MAX_WAIT_MS,
          );
          const timedOut = await this.waitFor(task.id, timeout, signal);
          this.clearPendingWake(scope.chatId, task.id);
          return this.snapshotWithDiff(task.id, timedOut);
        },
      },
      {
        name: "task_send",
        description:
          "Send a follow-up message to one of your delegated tasks, keeping its conversation. On a finished task this starts a new turn; on a running task it queues after the current turn, or interrupts and redirects immediately when interrupt is true. With wait: true it blocks until the task finishes, needs the user, or times out.",
        inputSchema: {
          type: "object",
          properties: {
            taskId: { type: "string" },
            message: { type: "string", description: "Follow-up instruction for the child." },
            interrupt: {
              type: "boolean",
              description:
                "If the child is running or waiting, stop its current turn and pivot immediately to this message.",
            },
            wait: { type: "boolean" },
            timeoutMs: {
              type: "number",
              description: "Longest wait when wait is true (max 600000).",
            },
          },
          required: ["taskId", "message"],
        },
        handler: (scope, args, signal) => this.sendToTask(scope, args, signal),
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
          this.followUps.delete(task.id);
          this.steering.delete(task.id);
          this.clearPendingWake(scope.chatId, task.id);
          if (task.status === "queued") {
            this.cancelling.add(task.id);
            this.settle(task, "cancelled");
          } else if (!finishedStatuses.includes(task.status)) {
            this.cancelling.add(task.id);
            await this.deps.chats().cancel(task.childChatId);
          }
          return this.snapshot(task.id);
        },
      },
      {
        name: "orchestrator_capabilities",
        description:
          "Which agents can take delegated tasks, their available models and effort levels, and the limits that apply.",
        inputSchema: {
          type: "object",
          properties: {
            search: {
              type: "string",
              description:
                "Optional filter to search all models (including older ones) by id or name.",
            },
          },
        },
        handler: async (scope, args) => {
          const search = optional(args.search, "search", 128)?.toLowerCase();
          const chats = this.deps.chats();
          const agents = (await this.deps.agents())
            .filter((agent) => chats.supports(agent.id))
            .map((agent) => {
              const config = chats.agentConfig(agent.id) ?? this.deps.store.agentConfig?.(agent.id);
              const modelOption = config?.find((item) => item.category === "model");
              const effortOption = config?.find((item) => item.category === "thought_level");
              let models: { id: string; name: string }[] | undefined;
              let omittedModels: number | undefined;
              if (modelOption?.values.length) {
                if (search) {
                  models = modelOption.values
                    .filter(
                      (item) =>
                        item.value.toLowerCase().includes(search) ||
                        item.name.toLowerCase().includes(search),
                    )
                    .map(({ value, name }) => ({ id: value, name }));
                } else {
                  const { main, more } = splitModels(modelOption.values);
                  models = main.map(({ value, name }) => ({ id: value, name }));
                  if (more.length) omittedModels = more.length;
                }
              }
              const efforts = effortOption?.values.length
                ? effortOption.values.map((item) => item.value)
                : undefined;
              return {
                id: agent.id,
                name: agent.name,
                available: agent.installed,
                ...(models ? { models } : {}),
                ...(omittedModels ? { omittedModels } : {}),
                ...(efforts ? { efforts } : {}),
              };
            });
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

function formatWakePrompt(events: WakeEvent[]): string {
  const header =
    events.length === 1
      ? "[Kairo: delegated task update]"
      : `[Kairo: ${events.length} delegated task updates]`;
  const lines = events.map((event) => {
    if (event.kind === "waiting") {
      return `Task "${event.title}" (taskId: ${event.taskId}) is waiting for user approval: ${event.approvalTitle}.\nOnly the user can approve it in the task card.`;
    }
    const base = `Task "${event.title}" (taskId: ${event.taskId}) ${event.status}.`;
    return event.summary ? `${base}\nSummary:\n${event.summary}` : base;
  });
  return [
    header,
    "",
    ...lines.flatMap((line, index) => (index ? ["", line] : [line])),
    "",
    "Call task_status for full details (including diff stats) or task_send to send a follow-up.",
  ].join("\n");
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

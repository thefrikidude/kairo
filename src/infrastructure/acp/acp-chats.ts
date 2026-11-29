import type {
  AgentState,
  AgentStatus,
  ChatCommand,
  ChatConfigOption,
  ChatEvent,
  ChatLive,
  ChatThread,
  ChatToolCall,
} from "../../domain/chat.js";
import { randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import {
  AcpSession,
  type AcpCommand,
  type AcpHandlers,
  type AcpMcpServer,
  type AcpToolUpdate,
} from "./acp-session.js";

import { localCommands as profileCommands, type LocalCommand } from "./acp-profiles.js";
import { buildHandoff } from "./handoff.js";

export { acpCommand } from "./acp-profiles.js";

type Draft = Omit<ChatEvent, "id" | "createdAt" | "tool">;

/** Longest result text kept for one tool call. */
const OUTPUT_LIMIT = 32_000;
const clipOutput = (text: string): string =>
  text.length > OUTPUT_LIMIT ? `${text.slice(0, OUTPUT_LIMIT)}\n… output cut` : text;

/** How a message to the agent ended; reported to `finished` so an orchestrator can follow it. */
export type TurnOutcome = { status: "completed" | "failed" | "cancelled"; error?: string };

type Entry = {
  session?: AcpSession;
  starting?: Promise<AcpSession>;
  /** Counts resets, so a start that was given up on cannot take over the entry. */
  generation: number;
  /** The session's tool servers changed; reconnect before the next message. */
  stale?: boolean;
  /** The agent this conversation runs on; switching agents starts a new process. */
  agentId?: string;
  /** The folder the agent runs in, which decides which project commands it offers. */
  directory?: string;
  /** Settings the user picked, applied again if the agent process has to restart. */
  chosen: Record<string, string>;
  config?: ChatConfigOption[];
  /** Changes shown already but still on their way to the agent, by setting id. */
  pending?: Record<string, string>;
  /** The changes to the agent's settings are sent one after another; this is the last of them. */
  applying?: Promise<void>;
  commands?: ChatCommand[];
  /** The session that has already taken part in this chat, so needs no history. */
  caughtUp?: AcpSession;
  /** Set when the saved conversation could not be resumed; reported when a message is sent. */
  lostContext?: string;
  live: ChatLive;
  /** Stop was pressed before the agent was ready to receive the message. */
  stopped?: boolean;
  /** When the agent last did anything (a reply, a tool call, a request), for spotting a stall. */
  activityAt?: number;
  /** The tool the agent is running now, for the status list. */
  action?: string;
  /** Tool calls that have started and not finished; an agent with one running is never stalled. */
  tools?: Map<
    string,
    { title?: string; command?: string; kind?: string; background?: boolean; startedAt: number }
  >;
  /** Every tool call of this session, merged from its updates; saved as they change. */
  records?: Map<string, ChatToolCall>;
  /**
   * Commands the agent started in the background, which keep running after the turn ends. They
   * are over when their output file says so; where there is none, when the agent speaks up again.
   */
  background?: Map<string, { command?: string; title?: string; startedAt: number; file?: string }>;
  /** Why the last message ended badly, until the next message is sent. */
  failure?: { text: string; at: number };
  /** A question the agent asked the user, waiting for the answer. */
  question?: { resolve(answer: string): void; reject(error: Error): void };
};

/**
 * One ACP conversation per chat. History goes through `append` (the SQLite journal); anything
 * still in flight (streamed text, a pending permission) is live state the UI reads with the
 * thread and refreshes whenever `changed` fires.
 */
export class AcpChats {
  private readonly entries = new Map<string, Entry>();
  /** Agents being started just to read their settings, so a chat does not start a second copy. */
  private readonly probing = new Map<string, Promise<void>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private closed = false;

  constructor(
    private readonly deps: {
      append(chatId: string, events: Draft[], agentId?: string): ChatThread;
      changed(chatId: string): void;
      command(agentId: string): AcpCommand | undefined;
      start?: typeof AcpSession.start;
      /** Tool servers each agent session gets; `close` is called when that session ends. */
      tools?: { open(chatId: string): Promise<AcpMcpServer[]>; close(chatId: string): void };
      /** How often to look for background commands that have finished. */
      backgroundPollMs?: number;
      /** How long a working agent may stay silent before it counts as stalled. */
      stallMs?: number;
      /** A message to the agent has ended, however it ended. */
      finished?(chatId: string, outcome: TurnOutcome): void;
      /** Commands Kairo adds for an agent; defaults to each agent's profile. */
      localCommands?(agentId: string): LocalCommand[];
      /** What was saved about this chat's agent: its session id and the settings the user chose. */
      loadState?(chatId: string): {
        agentId?: string;
        sessionId?: string;
        config: Record<string, string>;
      };
      saveSession?(chatId: string, agentId: string, sessionId: string): void;
      /** The conversation this agent had in this chat; each agent keeps its own. */
      sessionFor?(chatId: string, agentId: string): string | undefined;
      /** The chat's journal, for telling an agent what it missed. */
      history?(chatId: string): ChatEvent[];
      /** How far the journal had already been passed on to this agent. */
      handoffMark?(chatId: string, agentId: string): number;
      saveHandoff?(
        chatId: string,
        record: {
          agentId: string;
          upToSeq: number;
          strategy: string;
          items: number;
          omitted: number;
        },
      ): void;
      /** The name shown for an agent. */
      agentName?(agentId: string): string;
      saveConfig?(chatId: string, config: Record<string, string>): void;
      /** Commands this agent offered before, shown until its process has started. */
      cachedCommands?(
        chatId: string,
        agentId: string,
        directory: string,
      ): ChatCommand[] | undefined;
      /** The settings this agent offered at its last start, shown until its process has started. */
      cachedConfig?(agentId: string): ChatConfigOption[] | undefined;
      saveConfigOptions?(agentId: string, options: ChatConfigOption[]): void;
      /** The model and effort last picked for this agent, which a new chat starts with. */
      agentChoices?(agentId: string): Record<string, string>;
      saveAgentChoice?(agentId: string, configId: string, value: string): void;
      /** A tool call started or changed; keep its latest state. */
      saveTool?(chatId: string, call: ChatToolCall): void;
      saveCommands?(
        chatId: string,
        agentId: string,
        directory: string,
        commands: ChatCommand[],
      ): void;
    },
  ) {}

  /** How many chats are replying or have a command running in the background. */
  busyCount(): number {
    let count = 0;
    for (const entry of this.entries.values())
      if (entry.live.busy || entry.background?.size) count++;
    return count;
  }

  supports(agentId: string): boolean {
    return !!this.deps.command(agentId);
  }

  live(chatId: string): ChatLive | undefined {
    const live = this.entries.get(chatId)?.live;
    return live?.busy ? live : undefined;
  }

  /** The permission request the agent is waiting on, if any. */
  pending(chatId: string): ChatLive["permission"] {
    return this.entries.get(chatId)?.live.permission;
  }

  /**
   * What the agent is doing, for the status list; nothing for a chat whose agent has not run in
   * this session (the caller shows those as idle).
   */
  status(
    chatId: string,
    now = Date.now(),
  ): Pick<AgentStatus, "state" | "detail" | "since" | "approval" | "question"> | undefined {
    const entry = this.entries.get(chatId);
    if (!entry) return undefined;
    const since = entry.activityAt ?? now;
    if (entry.live.permission)
      return {
        state: "needs_you",
        detail: entry.live.permission.title,
        since,
        approval: entry.live.permission,
      };
    if (entry.live.question)
      return {
        state: "needs_you",
        detail: entry.live.question.text,
        since,
        question: { text: entry.live.question.text, options: entry.live.question.options },
      };
    if (entry.live.busy) {
      // A tool call in flight is work, however long it runs and however quiet it is.
      const running = [...(entry.tools?.values() ?? [])].at(-1);
      if (running)
        return {
          state: "working",
          detail: running.command
            ? `Running ${running.command}`
            : running.kind === "execute"
              ? "Running a command"
              : (running.title ?? "Running a tool"),
          since: running.startedAt,
        };
      const state: AgentState =
        now - since > (this.deps.stallMs ?? 10 * 60_000) ? "stalled" : "working";
      return {
        state,
        detail: entry.action ?? (entry.live.starting ? "Starting the agent" : "Working"),
        since,
      };
    }
    // The turn is over but a command the agent started in the background is still going.
    const tasks = [...(entry.background?.values() ?? [])];
    const latest = tasks.at(-1);
    if (latest)
      return {
        state: "working",
        detail: `Running in the background: ${latest.command ?? latest.title ?? "a task"}${tasks.length > 1 ? ` (+${tasks.length - 1} more)` : ""}`,
        since: latest.startedAt,
      };
    if (entry.failure)
      return { state: "failed", detail: entry.failure.text, since: entry.failure.at };
    return undefined;
  }

  /** Puts a question to the user and waits for the answer (the next message they send). */
  ask(chatId: string, text: string, options?: string[], signal?: AbortSignal): Promise<string> {
    const entry = this.entry(chatId);
    if (entry.question) return Promise.reject(new Error("A question is already waiting."));
    return new Promise<string>((resolve, reject) => {
      const done = () => {
        entry.question = undefined;
        entry.live = { ...entry.live, question: undefined };
        signal?.removeEventListener("abort", onAbort);
        this.changed(chatId, true);
      };
      const onAbort = () => {
        done();
        reject(new Error("The question was withdrawn."));
      };
      entry.question = {
        resolve: (answer) => {
          done();
          resolve(answer);
        },
        reject: (error) => {
          done();
          reject(error);
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      entry.activityAt = Date.now();
      entry.live = { ...entry.live, question: { id: randomUUID(), text, options } };
      this.changed(chatId, true);
    });
  }

  /** True when the agent is waiting for an answer to a question. */
  asking(chatId: string): boolean {
    return !!this.entries.get(chatId)?.question;
  }

  /** Answers the pending question. */
  answerQuestion(chatId: string, answer: string): void {
    this.entries.get(chatId)?.question?.resolve(answer);
  }

  /** Saves the user's message and starts the agent's reply in the background. */
  async send(
    chatId: string,
    directory: string,
    agentId: string,
    text: string,
    options?: { record?: boolean },
  ): Promise<void> {
    const command = this.deps.command(agentId);
    if (!command) throw new Error("This agent cannot chat in Kairo yet.");
    const entry = this.entry(chatId);
    if (entry.live.busy) throw new Error("The agent is still replying. Stop it or wait.");
    // Reconnecting would kill background commands, so a stale session waits for those to end.
    if ((entry.agentId && entry.agentId !== agentId) || (entry.stale && !entry.background?.size))
      this.reset(entry, chatId);
    this.adopt(entry, agentId);
    entry.live = { busy: true, starting: !entry.session, text: "" };
    entry.stopped = false;
    entry.failure = undefined;
    entry.action = undefined;
    entry.tools = undefined;
    entry.activityAt = Date.now();
    if (options?.record !== false) this.deps.append(chatId, [{ kind: "user", text }], agentId);
    this.changed(chatId, true);
    void this.run(chatId, entry, command, directory, agentId, text);
  }

  /** Settings offered by this agent, from a live session or the last saved probe. */
  agentConfig(agentId: string): ChatConfigOption[] | undefined {
    for (const entry of this.entries.values()) {
      if (entry.agentId !== agentId) continue;
      const live = entry.session?.config ?? entry.config;
      if (live?.length) return live;
    }
    return this.deps.cachedConfig?.(agentId);
  }

  /**
   * The agent's settings (model and so on). Before its process has started these are from its last
   * start; changes still on their way to the agent are shown as if already made.
   */
  config(chatId: string): ChatConfigOption[] | undefined {
    const entry = this.entries.get(chatId);
    const live = entry?.session?.config ?? entry?.config;
    const cached = !live && entry?.agentId ? this.deps.cachedConfig?.(entry.agentId) : undefined;
    const base = live ?? cached;
    if (!base || !entry) return base;
    // Picks are shown at once: this chat's own for an agent not started yet, and those not yet
    // applied for one that is running.
    const shown = live ? entry.pending : entry.chosen;
    return base.map((option) => {
      const picked = shown?.[option.id];
      return picked && option.values.some((item) => item.value === picked)
        ? { ...option, current: picked }
        : option;
    });
  }

  /** The agent that `config` and `commands` describe. */
  agentOf(chatId: string): string | undefined {
    return this.entries.get(chatId)?.agentId;
  }

  /**
   * The slash commands for the chat: Kairo's own for this agent first, then the ones the agent
   * offers (the ones it offered last time until it has started).
   */
  commands(chatId: string): ChatCommand[] | undefined {
    const entry = this.entries.get(chatId);
    const offered = this.offered(chatId);
    // If the agent starts offering a command of the same name, its own version wins.
    const own = entry?.agentId
      ? this.local(entry.agentId)
          .filter((command) => !offered?.some((item) => item.name === command.name))
          .map(({ name, description }) => ({ name, description }))
      : [];
    return own.length || offered ? [...own, ...(offered ?? [])] : undefined;
  }

  /** What the agent itself offers: its live list, or the one saved from last time. */
  private offered(chatId: string): ChatCommand[] | undefined {
    const entry = this.entries.get(chatId);
    return (
      entry?.commands ??
      (entry?.agentId && entry.directory
        ? this.deps.cachedCommands?.(chatId, entry.agentId, entry.directory)
        : undefined)
    );
  }

  private local(agentId: string): LocalCommand[] {
    return (this.deps.localCommands ?? profileCommands)(agentId);
  }

  /**
   * Runs a message that is one of Kairo's own commands for this agent (for example /plan) by
   * changing the agent's setting. Returns false for anything else, which goes to the agent.
   */
  async runLocal(
    chatId: string,
    directory: string,
    agentId: string,
    text: string,
  ): Promise<boolean> {
    const name = /^\/([^\s/]+)\s*$/.exec(text.trim())?.[1];
    const command = name ? this.local(agentId).find((item) => item.name === name) : undefined;
    if (!command) return false;
    // The agent's own command of the same name wins.
    if (this.offered(chatId)?.some((item) => item.name === command.name)) return false;
    const entry = this.entry(chatId);
    if (entry.live.busy) throw new Error("Wait for the agent to finish replying first.");
    const agentCommand = this.deps.command(agentId);
    if (!agentCommand) return false;
    if (entry.agentId && entry.agentId !== agentId) this.reset(entry, chatId);
    this.adopt(entry, agentId);
    entry.directory = directory;
    const session = await this.ensure(chatId, entry, agentCommand, directory, agentId);
    const option = session.config.find((item) => item.id === command.configId);
    if (!option?.values.some((item) => item.value === command.value)) {
      this.deps.append(chatId, [
        { kind: "notice", text: `${command.label} is not available here.`, agentId },
      ]);
    } else {
      await this.setConfig(chatId, command.configId, command.value);
      this.deps.append(chatId, [{ kind: "switch", text: command.label, agentId }]);
    }
    this.changed(chatId, true);
    return true;
  }

  /**
   * Starts an agent just to read what it offers (models, effort, permission modes) and saves
   * that, so the pickers can show it before any chat has started one. No message is sent.
   */
  probe(agentId: string, directory: string): Promise<void> {
    const running = this.probing.get(agentId);
    if (running) return running;
    const command = this.deps.command(agentId);
    if (!command) return Promise.resolve();
    const work = (async () => {
      const session = await (this.deps.start ?? AcpSession.start)(command, directory, {
        delta: () => {},
        item: () => {},
        permission: () => {},
      });
      try {
        this.deps.saveConfigOptions?.(agentId, session.config);
      } finally {
        session.close();
      }
      // Chats waiting on this agent's list can show it now.
      for (const [id, entry] of this.entries)
        if (entry.agentId === agentId && !entry.session) this.changed(id, true);
    })().finally(() => this.probing.delete(agentId));
    this.probing.set(agentId, work);
    return work;
  }

  /** Starts the agent ahead of the first message, so its settings can be shown and changed. */
  prepare(chatId: string, directory: string, agentId: string): void {
    const command = this.deps.command(agentId);
    if (!command) return;
    const entry = this.entry(chatId);
    if (entry.live.busy) return;
    if (entry.agentId && entry.agentId !== agentId) {
      // Replacing the agent would kill its background commands; send() does that when asked to.
      if (entry.background?.size) return;
      this.reset(entry, chatId);
    } else if (entry.session || entry.starting) return;
    this.adopt(entry, agentId);
    entry.directory = directory;
    // What the agent offered last time can be shown while it starts.
    if (this.commands(chatId) || this.config(chatId)) this.changed(chatId, true);
    // Two copies of the same adapter starting together are both slow, so a chat whose agent is
    // being probed waits for that to finish, which also gives it the agent's list.
    const probing = this.probing.get(agentId);
    const { generation } = entry;
    (probing
      ? probing
          .catch(() => {})
          .then(() => {
            // The chat may have switched agents while it waited.
            if (entry.generation !== generation) throw new Error("The chat was closed.");
            return this.ensure(chatId, entry, command, directory, agentId);
          })
      : this.ensure(chatId, entry, command, directory, agentId)
    ).then(
      () => this.changed(chatId, true),
      () => {
        // Quiet here; sending a message will try again and report what went wrong.
        if (entry.generation === generation) entry.starting = undefined;
      },
    );
  }

  /**
   * Changes one of the agent's settings. The change shows at once; telling the agent happens
   * behind it, in order, and before the next message is sent.
   */
  async setConfig(chatId: string, configId: string, value: string): Promise<void> {
    const entry = this.entries.get(chatId);
    if (!entry) throw new Error("The agent is not running yet.");
    if (entry.live.busy) throw new Error("Wait for the agent to finish replying first.");
    const known = this.config(chatId)?.find((option) => option.id === configId);
    if (!known?.values.some((item) => item.value === value))
      throw new Error("The agent is not running yet.");
    entry.chosen[configId] = value;
    this.deps.saveConfig?.(chatId, entry.chosen);
    // Model and effort carry over to new chats with this agent; permissions are chosen each time.
    if (entry.agentId && (known.category === "model" || known.category === "thought_level"))
      this.deps.saveAgentChoice?.(entry.agentId, configId, value);
    const session = entry.session;
    if (session) {
      entry.pending = { ...entry.pending, [configId]: value };
      entry.applying = (entry.applying ?? Promise.resolve())
        .then(async () => {
          entry.config = await session.setConfig(configId, value);
        })
        .catch(() => {
          // The agent refused: show what it really has.
          delete entry.chosen[configId];
          this.deps.saveConfig?.(chatId, entry.chosen);
        })
        .finally(() => {
          if (entry.pending?.[configId] === value) delete entry.pending[configId];
          this.changed(chatId, true);
        });
    }
    this.changed(chatId, true);
  }

  answer(chatId: string, requestId: string, optionId?: string): void {
    const entry = this.entries.get(chatId);
    if (!entry?.session || !entry.live.permission || entry.live.permission.id !== requestId) return;
    const label = entry.live.permission.options.find((option) => option.id === optionId)?.name;
    const title = entry.live.permission.title;
    entry.session.answer(requestId, optionId);
    entry.activityAt = Date.now();
    entry.live = { ...entry.live, permission: undefined };
    this.deps.append(chatId, [
      { kind: "permission", text: label ? `${label}: ${title}` : `Cancelled: ${title}` },
    ]);
    this.changed(chatId, true);
  }

  async cancel(chatId: string): Promise<void> {
    const entry = this.entries.get(chatId);
    if (!entry?.live.busy) return;
    entry.question?.reject(new Error("The user stopped the agent."));
    if (entry.live.permission) {
      entry.live = { ...entry.live, permission: undefined };
      this.changed(chatId, true);
    }
    if (entry.session) await entry.session.cancel();
    else entry.stopped = true;
  }

  closeChat(chatId: string): void {
    const entry = this.entries.get(chatId);
    if (entry) this.reset(entry, chatId);
    this.entries.delete(chatId);
  }

  /**
   * Makes every running agent reconnect before its next message, to pick up changed session tools.
   * Nothing is closed now: a parent waiting on child tasks must stay connected to be woken.
   */
  reconnectOnNextMessage(): void {
    for (const entry of this.entries.values())
      if (entry.session || entry.starting) entry.stale = true;
  }

  /** Sets the entry's agent. A chat that has picked nothing yet starts with this agent's last picks. */
  private adopt(entry: Entry, agentId: string): void {
    // What was picked on another agent's settings means nothing on this one.
    if (entry.agentId && entry.agentId !== agentId) entry.chosen = {};
    entry.agentId = agentId;
    for (const [id, value] of Object.entries(this.deps.agentChoices?.(agentId) ?? {}))
      if (!(id in entry.chosen)) entry.chosen[id] = value;
  }

  private entry(chatId: string): Entry {
    let entry = this.entries.get(chatId);
    if (!entry) {
      entry = {
        chosen: { ...this.deps.loadState?.(chatId).config },
        generation: 0,
        live: { busy: false, text: "" },
      };
      this.entries.set(chatId, entry);
    }
    return entry;
  }

  private reset(entry: Entry, chatId?: string): void {
    // Its agent process is going away, and its background commands with it.
    if (chatId) {
      for (const id of [...(entry.background?.keys() ?? [])]) this.endBackground(chatId, entry, id);
      this.interruptRecords(chatId, entry);
    }
    entry.background = undefined;
    entry.question?.reject(new Error("The chat was closed."));
    if (chatId) this.deps.tools?.close(chatId);
    entry.session?.close();
    entry.session = undefined;
    entry.starting = undefined;
    entry.generation++;
    entry.stale = false;
    entry.config = undefined;
    entry.commands = undefined;
    entry.pending = undefined;
  }

  /** Starts the agent process once; later callers share the same start. */
  private ensure(
    chatId: string,
    entry: Entry,
    command: AcpCommand,
    directory: string,
    agentId: string,
  ): Promise<AcpSession> {
    if (entry.session) return Promise.resolve(entry.session);
    const { generation } = entry;
    entry.starting ??= (async () => {
      const saved = this.deps.loadState?.(chatId);
      const earlier = this.deps.sessionFor
        ? this.deps.sessionFor(chatId, agentId)
        : saved?.agentId === agentId
          ? saved.sessionId
          : undefined;
      const session = await (this.deps.start ?? AcpSession.start)(
        command,
        directory,
        this.handlers(chatId, entry, agentId),
        earlier,
        await this.deps.tools?.open(chatId),
      );
      // The chat was closed or its agent replaced while this one was starting; nobody will use it.
      if (this.closed || this.entries.get(chatId) !== entry || entry.generation !== generation) {
        session.close();
        throw new Error("The chat was closed.");
      }
      // The saved id is kept until this conversation has a message in it: an agent cannot resume a
      // conversation that was never started, so saving an empty one would lose the real one.
      entry.lostContext =
        earlier && !session.resumed ? (session.resumeProblem ?? "no reason given") : undefined;
      // What the agent offers on its own, before this chat's choices are applied on top.
      this.deps.saveConfigOptions?.(agentId, session.config);
      for (const [id, value] of Object.entries(entry.chosen)) {
        const option = session.config.find((item) => item.id === id);
        if (option && option.current !== value) await session.setConfig(id, value).catch(() => {});
      }
      // Only now is the agent ready, with the saved settings applied, so the picker never shows
      // the agent's defaults for a moment first.
      entry.config = session.config;
      entry.session = session;
      return session;
    })();
    return entry.starting;
  }

  private handlers(chatId: string, entry: Entry, agentId: string): AcpHandlers {
    return {
      delta: (chunk) => {
        entry.activityAt = Date.now();
        entry.live = { ...entry.live, text: entry.live.text + chunk };
        this.changed(chatId);
      },
      item: (kind, body, toolCallId) => {
        entry.activityAt = Date.now();
        if (kind === "tool_call") entry.action = body;
        // A finished reply moves from live text into history, so it never shows twice.
        if (kind === "agent") entry.live = { ...entry.live, text: "" };
        this.deps.append(chatId, [
          { kind, text: body, agentId, ...(toolCallId ? { toolCallId } : {}) },
        ]);
        this.changed(chatId, true);
      },
      tool: (call) => {
        entry.activityAt = Date.now();
        this.record(chatId, entry, call);
        const tools = (entry.tools ??= new Map());
        const before = tools.get(call.id);
        if (call.status === "completed" || call.status === "failed") {
          tools.delete(call.id);
          // A command started in the background is "completed" at once, but keeps running.
          if (call.status === "completed" && (call.background ?? before?.background)) {
            (entry.background ??= new Map()).set(call.id, {
              command: call.command ?? before?.command,
              title: call.title ?? before?.title,
              startedAt: before?.startedAt ?? Date.now(),
              file: outputFileOf(call.output),
            });
            this.watchBackground();
            this.changed(chatId, true);
          }
          return;
        }
        tools.set(call.id, {
          title: call.title ?? before?.title,
          command: call.command ?? before?.command,
          kind: call.kind ?? before?.kind,
          background: call.background ?? before?.background,
          startedAt: before?.startedAt ?? Date.now(),
        });
      },
      woke: () => {
        // The agent spoke up with nothing asked of it: a background command it was waiting on
        // has finished. Only those without an output file to check are ended this way.
        for (const [id, task] of [...(entry.background ?? [])])
          if (!task.file) this.endBackground(chatId, entry, id);
        this.changed(chatId, true);
      },
      permission: (request) => {
        entry.activityAt = Date.now();
        entry.live = { ...entry.live, permission: request };
        this.changed(chatId, true);
      },
      config: (options) => {
        entry.config = options;
        this.changed(chatId, true);
      },
      commands: (commands) => {
        entry.commands = commands;
        if (entry.directory) this.deps.saveCommands?.(chatId, agentId, entry.directory, commands);
        this.changed(chatId, true);
      },
    };
  }

  /** Merges what an update says about a tool call into its record, and saves it. */
  private record(chatId: string, entry: Entry, call: AcpToolUpdate): void {
    const records = (entry.records ??= new Map());
    const before = records.get(call.id);
    const done = call.status === "completed" || call.status === "failed";
    const background = (call.background ?? before?.background) || undefined;
    const next: ChatToolCall = {
      id: call.id,
      parentId: call.parentId ?? before?.parentId,
      name: call.name ?? before?.name,
      kind: call.kind ?? before?.kind,
      title: call.title ?? before?.title,
      description: call.description ?? before?.description,
      command: call.command ?? before?.command,
      // Later updates that carry no status must not undo a finished call.
      status: done ? (call.status as "completed" | "failed") : (before?.status ?? "running"),
      output: call.output !== undefined ? clipOutput(call.output) : before?.output,
      background,
      outputFile:
        (done && background ? outputFileOf(call.output) : undefined) ?? before?.outputFile,
      exitCode: before?.exitCode,
      startedAt: before?.startedAt ?? Date.now(),
      finishedAt: done ? Date.now() : before?.finishedAt,
      endedAt: before?.endedAt,
    };
    records.set(call.id, next);
    this.deps.saveTool?.(chatId, next);
    this.changed(chatId);
  }

  /** A background command stopped running; `code` is its exit code when the agent told us. */
  private endBackground(chatId: string, entry: Entry, id: string, code?: number): void {
    entry.background?.delete(id);
    const record = entry.records?.get(id);
    if (!record) return;
    const next = { ...record, endedAt: Date.now(), exitCode: code ?? record.exitCode };
    entry.records?.set(id, next);
    this.deps.saveTool?.(chatId, next);
  }

  /** Calls still marked running when a turn ends or the agent goes away were cut off. */
  private interruptRecords(chatId: string, entry: Entry): void {
    for (const [id, record] of entry.records ?? []) {
      if (record.status !== "running") continue;
      const next: ChatToolCall = { ...record, status: "interrupted", finishedAt: Date.now() };
      entry.records?.set(id, next);
      this.deps.saveTool?.(chatId, next);
    }
  }

  private pollTimer?: ReturnType<typeof setInterval>;
  private polling = false;

  /** Starts looking for finished background commands, for as long as there are any. */
  private watchBackground(): void {
    this.pollTimer ??= setInterval(
      () => void this.pollBackground(),
      this.deps.backgroundPollMs ?? 2000,
    );
  }

  private async pollBackground(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      const longest = 6 * 3_600_000;
      let any = false;
      for (const [chatId, entry] of this.entries) {
        for (const [id, task] of [...(entry.background ?? [])]) {
          const code = task.file ? await exitCode(task.file) : undefined;
          if (code !== undefined || Date.now() - task.startedAt > longest) {
            this.endBackground(chatId, entry, id, code);
            this.changed(chatId, true);
          } else any = true;
        }
      }
      if (!any || this.closed) {
        clearInterval(this.pollTimer);
        this.pollTimer = undefined;
      }
    } finally {
      this.polling = false;
    }
  }

  close(): void {
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    for (const id of [...this.entries.keys()]) this.closeChat(id);
  }

  private async run(
    chatId: string,
    entry: Entry,
    command: AcpCommand,
    directory: string,
    agentId: string,
    text: string,
  ): Promise<void> {
    let outcome: TurnOutcome = { status: "completed" };
    try {
      const session = await this.ensure(chatId, entry, command, directory, agentId);
      // Settings picked a moment ago must reach the agent before this message does.
      await entry.applying;
      entry.live = { ...entry.live, starting: false };
      this.changed(chatId, true);
      const name = (id?: string) => (id ? (this.deps.agentName?.(id) ?? id) : "Agent");
      // An agent that did not take part in earlier turns is told what it missed, ahead of the
      // message. If its own conversation could not be picked up it gets all of it.
      // A session that has already taken part has missed nothing: switching agents replaces it.
      const handoff =
        this.deps.history && entry.caughtUp !== session
          ? buildHandoff({
              events: this.deps.history(chatId),
              target: agentId,
              resumed: session.resumed,
              mark: this.deps.handoffMark?.(chatId, agentId) ?? 0,
              name,
            })
          : undefined;
      if (handoff) {
        const why =
          entry.lostContext !== undefined
            ? ` (its own earlier conversation could not be resumed: ${entry.lostContext})`
            : "";
        const omitted = handoff.omitted ? `, ${handoff.omitted} older left out` : "";
        this.deps.append(chatId, [
          {
            kind: "notice",
            text: `Sent ${name(agentId)} the conversation so far: ${handoff.items} ${handoff.items === 1 ? "item" : "items"}${omitted}${why}.`,
            agentId,
          },
        ]);
      } else if (entry.lostContext !== undefined) {
        this.deps.append(chatId, [
          {
            kind: "notice",
            text: `Kairo could not pick up this chat's earlier conversation, so the agent starts without remembering it (${entry.lostContext}).`,
            agentId,
          },
        ]);
      }
      entry.lostContext = undefined;
      if (entry.stopped) outcome = { status: "cancelled" };
      else {
        let reply: string | undefined;
        const before = entry.activityAt;
        try {
          reply = await session.prompt(handoff ? handoff.text + text : text);
          if (reply === "cancelled") outcome = { status: "cancelled" };
        } finally {
          // The history counts as delivered once the agent has answered or started working; a
          // message that failed before that is sent with it again next time.
          if ((reply !== undefined && reply !== "cancelled") || entry.activityAt !== before) {
            entry.caughtUp = session;
            if (handoff) this.deps.saveHandoff?.(chatId, { agentId, ...handoff });
          }
          // Now the conversation exists, so this is the one to resume next time.
          this.deps.saveSession?.(chatId, agentId, session.sessionId);
        }
      }
    } catch (error) {
      // The agent process may be dead or confused; the next message starts a fresh one.
      this.reset(entry, chatId);
      outcome = {
        status: entry.stopped ? "cancelled" : "failed",
        error: error instanceof Error ? error.message : String(error),
      };
      if (outcome.status === "failed") entry.failure = { text: outcome.error!, at: Date.now() };
      if (!this.closed)
        this.deps.append(chatId, [
          { kind: "notice", text: error instanceof Error ? error.message : String(error), agentId },
        ]);
    } finally {
      entry.live = { busy: false, text: "" };
      entry.action = undefined;
      entry.tools = undefined;
      this.interruptRecords(chatId, entry);
      if (!this.closed) {
        this.changed(chatId, true);
        this.deps.finished?.(chatId, outcome);
      }
    }
  }

  /** Streamed text arrives in bursts; refresh at most every 50 ms unless something finished. */
  private changed(chatId: string, now = false): void {
    if (this.closed) return;
    if (now) {
      clearTimeout(this.timers.get(chatId));
      this.timers.delete(chatId);
      this.deps.changed(chatId);
      return;
    }
    if (this.timers.has(chatId)) return;
    this.timers.set(
      chatId,
      setTimeout(() => {
        this.timers.delete(chatId);
        if (!this.closed) this.deps.changed(chatId);
      }, 50),
    );
  }
}

/**
 * Where a background command writes its output, from the sentence the agent reports ("…Output is
 * being written to: /path/b1.output."). The sentence's own full stop is not part of the path.
 */
function outputFileOf(text: string | undefined): string | undefined {
  return /written to:\s+(\S+)/.exec(text ?? "")?.[1]?.replace(/[.,;:)\]]+$/, "");
}

/**
 * The exit code at the end of a background command's output file, once it has finished: Claude
 * appends a line such as "[exited with code 0]". Nothing yet (or no file) means still running.
 */
async function exitCode(file: string): Promise<number | undefined> {
  try {
    const handle = await open(file, "r");
    try {
      const { size } = await handle.stat();
      const length = Math.min(size, 256);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, size - length);
      const match = /\[exited with code (-?\d+)\]\s*$/.exec(buffer.toString("utf8"));
      return match ? Number(match[1]) : undefined;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

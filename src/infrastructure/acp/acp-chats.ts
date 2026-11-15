import type { ChatEvent, ChatLive, ChatThread } from "../../domain/chat.js";
import { AcpSession, type AcpCommand, type AcpHandlers } from "./acp-session.js";

/** Agents Kairo can chat with over ACP, and how to start each one's ACP adapter. */
export function acpCommand(
  agentId: string,
  path?: string,
  installed?: string,
): AcpCommand | undefined {
  const env: NodeJS.ProcessEnv = path ? { PATH: path } : {};
  if (agentId !== "claude") return undefined;
  // Tests and the verify harness point this at the fixture agent instead of a real adapter.
  const override = process.env.KAIRO_ACP_AGENT;
  if (override) {
    const [command, ...args] = JSON.parse(override) as string[];
    if (command) return { command, args, env };
  }
  // Pinned so a new adapter release cannot change behaviour under us.
  const args = ["-y", "@agentclientprotocol/claude-agent-acp@0.107.0"];
  // The adapter bundles its own ~330 MB Claude binary. With Claude already installed, run that
  // one instead and skip downloading the bundled copy.
  if (installed)
    return {
      command: "npx",
      args,
      env: { ...env, CLAUDE_CODE_EXECUTABLE: installed, npm_config_omit: "optional" },
    };
  return { command: "npx", args, env };
}

type Draft = Omit<ChatEvent, "id" | "createdAt">;
type Entry = {
  session?: AcpSession;
  starting?: Promise<AcpSession>;
  live: ChatLive;
  /** Stop was pressed before the agent was ready to receive the message. */
  stopped?: boolean;
};

/**
 * One ACP conversation per chat. History goes through `append` (the SQLite journal); anything
 * still in flight (streamed text, a pending permission) is live state the UI reads with the
 * thread and refreshes whenever `changed` fires.
 */
export class AcpChats {
  private readonly entries = new Map<string, Entry>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private closed = false;

  constructor(
    private readonly deps: {
      append(chatId: string, events: Draft[], agentId?: string): ChatThread;
      changed(chatId: string): void;
      command(agentId: string): AcpCommand | undefined;
      start?: typeof AcpSession.start;
    },
  ) {}

  supports(agentId: string): boolean {
    return !!this.deps.command(agentId);
  }

  live(chatId: string): ChatLive | undefined {
    const live = this.entries.get(chatId)?.live;
    return live?.busy ? live : undefined;
  }

  /** Saves the user's message and starts the agent's reply in the background. */
  async send(chatId: string, directory: string, agentId: string, text: string): Promise<void> {
    const command = this.deps.command(agentId);
    if (!command) throw new Error("This agent cannot chat in Kairo yet.");
    const entry = this.entries.get(chatId) ?? { live: { busy: false, text: "" } };
    if (entry.live.busy) throw new Error("The agent is still replying. Stop it or wait.");
    this.entries.set(chatId, entry);
    entry.live = { busy: true, starting: !entry.session, text: "" };
    entry.stopped = false;
    this.deps.append(chatId, [{ kind: "user", text }], agentId);
    this.changed(chatId, true);
    void this.run(chatId, entry, command, directory, agentId, text);
  }

  answer(chatId: string, requestId: string, optionId?: string): void {
    const entry = this.entries.get(chatId);
    if (!entry?.session || !entry.live.permission || entry.live.permission.id !== requestId) return;
    const label = entry.live.permission.options.find((option) => option.id === optionId)?.name;
    const title = entry.live.permission.title;
    entry.session.answer(requestId, optionId);
    entry.live = { ...entry.live, permission: undefined };
    this.deps.append(chatId, [
      { kind: "permission", text: label ? `${label}: ${title}` : `Cancelled: ${title}` },
    ]);
    this.changed(chatId, true);
  }

  async cancel(chatId: string): Promise<void> {
    const entry = this.entries.get(chatId);
    if (!entry?.live.busy) return;
    if (entry.session) await entry.session.cancel();
    else entry.stopped = true;
  }

  closeChat(chatId: string): void {
    this.entries.get(chatId)?.session?.close();
    this.entries.delete(chatId);
  }

  close(): void {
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
    const handlers: AcpHandlers = {
      delta: (chunk) => {
        entry.live = { ...entry.live, text: entry.live.text + chunk };
        this.changed(chatId);
      },
      item: (kind, body) => {
        // A finished reply moves from live text into history, so it never shows twice.
        if (kind === "agent") entry.live = { ...entry.live, text: "" };
        this.deps.append(chatId, [{ kind, text: body, agentId }]);
        this.changed(chatId, true);
      },
      permission: (request) => {
        entry.live = { ...entry.live, permission: request };
        this.changed(chatId, true);
      },
    };
    try {
      if (!entry.session) {
        entry.starting ??= (this.deps.start ?? AcpSession.start)(command, directory, handlers);
        entry.session = await entry.starting;
        entry.live = { ...entry.live, starting: false };
        this.changed(chatId, true);
      }
      if (!entry.stopped) await entry.session.prompt(text);
    } catch (error) {
      // The agent process may be dead or confused; the next message starts a fresh one.
      entry.session?.close();
      entry.session = undefined;
      entry.starting = undefined;
      if (!this.closed)
        this.deps.append(chatId, [
          { kind: "notice", text: error instanceof Error ? error.message : String(error), agentId },
        ]);
    } finally {
      entry.live = { busy: false, text: "" };
      if (!this.closed) this.changed(chatId, true);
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

import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import type { ChatCommand, ChatConfigOption } from "../../domain/chat.js";
import {
  PROTOCOL_VERSION,
  RequestError,
  client,
  methods,
  ndJsonStream,
  type ClientConnection,
  type RequestPermissionOutcome,
  type AvailableCommand,
  type McpServer,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk";

/** A tool server for the agent to use; only the HTTP kind is supported. */
export type AcpMcpServer = { name: string; url: string; headers: Record<string, string> };

/** How to start an agent that speaks ACP on its stdin and stdout. */
export type AcpCommand = { command: string; args: string[]; env?: NodeJS.ProcessEnv };

export type AcpPermissionRequest = {
  id: string;
  title: string;
  options: { id: string; name: string; kind: string }[];
};

/** What an ACP session reports while it runs. Kairo stores `item`s; the rest is live state. */
export type AcpHandlers = {
  /** Text of the reply being written, as it arrives. */
  delta(text: string): void;
  /** A finished piece of the conversation worth keeping. */
  item(kind: "agent" | "tool_call", text: string, toolCallId?: string): void;
  permission(request: AcpPermissionRequest): void;
  /** The agent changed its own settings, for example after switching model. */
  config?(options: ChatConfigOption[]): void;
  /** The agent's slash commands, sent when the session starts and whenever they change. */
  commands?(commands: ChatCommand[]): void;
  /** A tool call started or changed: its title and command fill in over several updates. */
  tool?(call: AcpToolUpdate): void;
  /** The agent started talking on its own, with no message of ours to answer (for example to report that a background job finished). */
  woke?(): void;
};

/** What one `tool_call` or `tool_call_update` says about a tool call; absent fields are unchanged. */
export type AcpToolUpdate = {
  id: string;
  title?: string;
  kind?: string;
  status?: string;
  /** For a shell command, the command line. */
  command?: string;
  /** The command was started to run in the background, so finishing the call does not end it. */
  background?: boolean;
  /** The call's result text, once there is one. */
  output?: string;
  /** The tool, for example Bash or Read. */
  name?: string;
  /** The agent's own short description of a command. */
  description?: string;
  /** The call that started this one, for what a sub-agent does. */
  parentId?: string;
};

const AUTH_REQUIRED = -32000;

export const chatCommands = (commands: AvailableCommand[]): ChatCommand[] =>
  commands.map((command) => ({
    name: command.name,
    description: command.description,
    hint: command.input?.hint,
  }));

/** Keeps the choices the UI can show (selects); flattens grouped options. */
export function chatConfig(options: SessionConfigOption[] | null | undefined): ChatConfigOption[] {
  return (options ?? []).flatMap((option) => {
    if (option.type !== "select") return [];
    const values = (option.options as { value?: string; name: string; options?: unknown[] }[])
      .flatMap((entry) =>
        "options" in entry && Array.isArray(entry.options)
          ? (entry.options as { value: string; name: string }[])
          : [entry as { value: string; name: string }],
      )
      .map((entry) => ({ value: entry.value, name: entry.name }));
    return [
      {
        id: option.id,
        name: option.name,
        category: option.category ?? undefined,
        current: option.currentValue,
        values,
      },
    ];
  });
}

/** One edit as text: the file, then the old lines with "-" and the new lines with "+". */
function diffText(block: { path?: string; oldText?: string | null; newText?: string }): string {
  const lines = (text: string | null | undefined, mark: string) =>
    text
      ? text
          .replace(/\n$/, "")
          .split("\n")
          .map((line) => `${mark} ${line}`)
      : [];
  return [block.path, ...lines(block.oldText, "-"), ...lines(block.newText, "+")].join("\n");
}

function toolUpdate(update: {
  toolCallId: string;
  title?: string | null;
  kind?: string | null;
  status?: string | null;
  rawInput?: unknown;
  rawOutput?: unknown;
  name?: string | null;
  _meta?: unknown;
  content?:
    | {
        type: string;
        content?: { type?: string; text?: string };
        path?: string;
        oldText?: string | null;
        newText?: string;
      }[]
    | null;
}): AcpToolUpdate {
  const input = update.rawInput as
    { command?: unknown; run_in_background?: unknown; description?: unknown } | null | undefined;
  // Claude's adapter names the tool, and the call a sub-agent's call belongs to, here.
  const claude = (
    update._meta as
      { claudeCode?: { toolName?: string; parentToolUseId?: string } } | null | undefined
  )?.claudeCode;
  const text =
    typeof update.rawOutput === "string"
      ? update.rawOutput
      : update.content?.find((block) => block.type === "content" && block.content?.type === "text")
          ?.content?.text;
  // An edit comes as diffs: Kairo shows what changed as lines marked + and -.
  const diffs = update.content?.filter((block) => block.type === "diff" && block.path) ?? [];
  const changes = diffs.length ? diffs.map(diffText).join("\n") : undefined;
  // Codex reports how a command ended here; a command that failed is a failed call.
  const exit = (update._meta as { terminal_exit?: { exit_code?: unknown } } | null | undefined)
    ?.terminal_exit?.exit_code;
  const failed = typeof exit === "number" && exit !== 0;
  return {
    id: update.toolCallId,
    title: update.title ?? undefined,
    kind: update.kind ?? undefined,
    status: failed ? "failed" : (update.status ?? undefined),
    command: typeof input?.command === "string" ? input.command : undefined,
    background: input?.run_in_background === true ? true : undefined,
    output: text ?? changes,
    name: update.name ?? claude?.toolName ?? undefined,
    description: typeof input?.description === "string" ? input.description : undefined,
    parentId: claude?.parentToolUseId,
  };
}

/** Where a conversation stands while updates arrive; shared with the notification handler. */
type Live = {
  /** Set once a first message has been sent to this process. */
  prompted?: boolean;
  sessionId?: string;
  /** A message of ours is being answered; text arriving outside one is the agent speaking up. */
  prompting?: boolean;
  wake?: ReturnType<typeof setTimeout>;
  /** `session/load` replays the old conversation as updates, which Kairo already has. */
  replaying: boolean;
  buffer: string;
  options: ChatConfigOption[];
  /** Output so far of commands whose agent streams it in `_meta` pieces (Codex), by call id. */
  streamed: Map<string, string>;
};

/** One agent process and its ACP conversation. */
export class AcpSession {
  private constructor(
    private readonly child: ReturnType<typeof spawn>,
    private readonly connection: ClientConnection,
    private readonly live: Live & { sessionId: string },
    /** True when an earlier conversation was picked up again rather than started anew. */
    readonly resumed: boolean,
    /** Why an earlier conversation could not be picked up, when one was asked for. */
    readonly resumeProblem: string | undefined,
    private readonly pending: Map<string, (outcome: RequestPermissionOutcome) => void>,
    private readonly guard: <T>(work: Promise<T>) => Promise<T>,
    private readonly handlers: AcpHandlers,
  ) {}

  /** The agent's own id for this conversation; keep it to resume the conversation later. */
  get sessionId(): string {
    return this.live.sessionId;
  }

  /** The agent's settings, as last reported. */
  get config(): ChatConfigOption[] {
    return this.live.options;
  }

  /** Changes one setting, for example the model, and returns the settings as they now are. */
  async setConfig(configId: string, value: string): Promise<ChatConfigOption[]> {
    const response = await this.guard(
      this.connection.agent.request(methods.agent.session.setConfigOption, {
        sessionId: this.live.sessionId,
        configId,
        value,
      }),
    );
    this.live.options = chatConfig(response.configOptions);
    return this.live.options;
  }

  /**
   * Starts the agent. With `resume` (the id from an earlier run) it picks that conversation up
   * again when the agent supports it, and quietly starts a new one when it cannot.
   */
  static async start(
    command: AcpCommand,
    cwd: string,
    handlers: AcpHandlers,
    resume?: string,
    tools: AcpMcpServer[] = [],
  ): Promise<AcpSession> {
    const child = spawn(command.command, command.args, {
      cwd,
      env: { ...process.env, ...command.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    // Rejects when the agent cannot start or dies, so a waiting request fails with its own words.
    const gone = new Promise<never>((_, reject) => {
      child.once("error", (error) =>
        reject(new Error(`Could not start the agent: ${error.message}`)),
      );
      child.once("exit", (code) =>
        reject(new Error(stderr.trim() || `The agent stopped unexpectedly (exit code ${code}).`)),
      );
    });
    gone.catch(() => {});
    const guard = <T>(work: Promise<T>): Promise<T> =>
      Promise.race([work, gone]).catch((error: unknown) => {
        throw friendly(error);
      });

    const live: Live = { replaying: false, buffer: "", options: [], streamed: new Map() };
    const flush = () => {
      if (live.buffer) handlers.item("agent", live.buffer);
      live.buffer = "";
    };
    const pending = new Map<string, (outcome: RequestPermissionOutcome) => void>();
    const app = client({ name: "kairo" }).onRequest(
      methods.client.session.requestPermission,
      ({ params, requestId }) =>
        new Promise((resolve) => {
          const id = String(requestId);
          pending.set(id, (outcome) => {
            pending.delete(id);
            resolve({ outcome });
          });
          handlers.permission({
            id,
            title: params.toolCall.title ?? "Use a tool",
            options: params.options.map((option) => ({
              id: option.optionId,
              name: option.name,
              kind: option.kind,
            })),
          });
        }),
    );
    app.onNotification(methods.client.session.update, ({ params }) => {
      // Updates arrive in order and these handlers do not wait, so the reply is built in order.
      if (live.sessionId && params.sessionId !== live.sessionId) return;
      const update = params.update;
      switch (update.sessionUpdate) {
        case "available_commands_update":
          handlers.commands?.(chatCommands(update.availableCommands));
          break;
        case "config_option_update":
          live.options = chatConfig(update.configOptions);
          handlers.config?.(live.options);
          break;
        case "agent_message_chunk":
          // Before the first message there is nothing to follow up on: text then is the adapter's
          // own start-up noise (such as a plugin warning), which does not belong in the chat.
          if (!live.replaying && live.prompted && update.content.type === "text") {
            if (!live.prompting) {
              // Nothing is waiting for this text, so no reply will flush it: do it once it stops.
              if (!live.buffer) handlers.woke?.();
              clearTimeout(live.wake);
              live.wake = setTimeout(flush, 700);
            }
            live.buffer += update.content.text;
            handlers.delta(update.content.text);
          }
          break;
        case "tool_call":
          if (!live.replaying) {
            flush();
            handlers.item("tool_call", update.title, update.toolCallId);
            handlers.tool?.(toolUpdate(update));
          }
          break;
        case "tool_call_update":
          if (!live.replaying) {
            const call = toolUpdate(update);
            // Codex sends a command's output as pieces in _meta, so they are put back together.
            const piece = (
              update._meta as { terminal_output_delta?: { data?: unknown } } | null | undefined
            )?.terminal_output_delta?.data;
            if (typeof piece === "string") {
              const all = (live.streamed.get(update.toolCallId) ?? "") + piece;
              live.streamed.set(update.toolCallId, all);
              call.output ??= all;
            }
            handlers.tool?.(call);
          }
          break;
      }
    });
    const connection = app.connect(
      ndJsonStream(
        Writable.toWeb(child.stdin!),
        // Node types the web stream as `any`-chunked; ACP reads bytes.
        Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
      ),
    );
    try {
      const init = await guard(
        connection.agent.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          // No file-system or terminal capabilities: the agent uses its own tools in its own cwd.
          clientCapabilities: {},
          clientInfo: { name: "kairo", version: "0.1.0" },
        }),
      );
      const capabilities = init.agentCapabilities;
      // An agent that cannot use HTTP tool servers is not sent any.
      const mcpServers: McpServer[] = capabilities?.mcpCapabilities?.http
        ? tools.map((tool) => ({
            type: "http" as const,
            name: tool.name,
            url: tool.url,
            headers: Object.entries(tool.headers).map(([name, value]) => ({ name, value })),
          }))
        : [];
      let sessionId: string | undefined;
      let resumeProblem: string | undefined;
      let options: SessionConfigOption[] | null | undefined;
      if (resume && !(capabilities?.sessionCapabilities?.resume || capabilities?.loadSession))
        resumeProblem = "this agent cannot resume conversations";
      if (resume && (capabilities?.sessionCapabilities?.resume || capabilities?.loadSession)) {
        try {
          live.sessionId = resume;
          if (capabilities.sessionCapabilities?.resume) {
            options = (
              await guard(
                connection.agent.request(methods.agent.session.resume, {
                  sessionId: resume,
                  cwd,
                  mcpServers,
                }),
              )
            ).configOptions;
          } else {
            live.replaying = true;
            options = (
              await guard(
                connection.agent.request(methods.agent.session.load, {
                  sessionId: resume,
                  cwd,
                  mcpServers,
                }),
              )
            ).configOptions;
          }
          sessionId = resume;
        } catch (error) {
          // The agent no longer has that conversation: start a new one instead.
          if (!(error instanceof RequestError) || error.code === AUTH_REQUIRED) throw error;
          resumeProblem = error.message;
          live.sessionId = undefined;
        } finally {
          live.replaying = false;
        }
      }
      const resumed = !!sessionId;
      if (!sessionId) {
        const created = await guard(
          connection.agent.request(methods.agent.session.new, { cwd, mcpServers }),
        );
        sessionId = created.sessionId;
        options = created.configOptions;
      }
      live.sessionId = sessionId;
      live.options = chatConfig(options);
      return new AcpSession(
        child,
        connection,
        live as Live & { sessionId: string },
        resumed,
        resumeProblem,
        pending,
        guard,
        handlers,
      );
    } catch (error) {
      connection.close();
      child.kill();
      throw error;
    }
  }

  /** Sends one user message and resolves with why the agent stopped, once its reply is complete. */
  async prompt(text: string): Promise<string> {
    // Anything the agent said on its own is flushed first, so it cannot run into this reply.
    clearTimeout(this.live.wake);
    if (this.live.buffer) this.handlers.item("agent", this.live.buffer);
    this.live.buffer = "";
    this.live.prompting = true;
    this.live.prompted = true;
    const response = await this.guard(
      this.connection.agent.request(methods.agent.session.prompt, {
        sessionId: this.live.sessionId,
        prompt: [{ type: "text", text }],
      }),
    ).finally(() => {
      this.live.prompting = false;
    });
    // The reply's last update arrives before this response, so the text is complete here.
    if (this.live.buffer) this.handlers.item("agent", this.live.buffer);
    this.live.buffer = "";
    return response.stopReason;
  }

  /** Answers a pending permission request; with no option the request counts as cancelled. */
  answer(id: string, optionId?: string): boolean {
    const resolve = this.pending.get(id);
    if (!resolve) return false;
    resolve(optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" });
    return true;
  }

  async cancel(): Promise<void> {
    for (const id of [...this.pending.keys()]) this.answer(id);
    await this.connection.agent
      .notify(methods.agent.session.cancel, { sessionId: this.live.sessionId })
      .catch(() => {});
  }

  close(): void {
    clearTimeout(this.live.wake);
    for (const id of [...this.pending.keys()]) this.answer(id);
    this.connection.close();
    this.child.kill();
  }
}

/** Turns protocol errors into sentences a person can act on. */
function friendly(error: unknown): Error {
  if (error instanceof RequestError && error.code === AUTH_REQUIRED)
    return new Error(
      "The agent needs you to sign in first. Run it once in a terminal, sign in, then try again.",
    );
  return error instanceof Error ? error : new Error(String(error));
}

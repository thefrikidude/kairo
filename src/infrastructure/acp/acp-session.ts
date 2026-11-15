import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import type { ChatCommand, ChatConfigOption } from "../../domain/chat.js";
import {
  PROTOCOL_VERSION,
  RequestError,
  client,
  methods,
  ndJsonStream,
  type ActiveSession,
  type ClientConnection,
  type RequestPermissionOutcome,
  type AvailableCommand,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk";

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
  item(kind: "agent" | "tool_call", text: string): void;
  permission(request: AcpPermissionRequest): void;
  /** The agent changed its own settings, for example after switching model. */
  config?(options: ChatConfigOption[]): void;
  /** The agent's slash commands, sent when the session starts and whenever they change. */
  commands?(commands: ChatCommand[]): void;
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

/** One agent process and its ACP conversation. */
export class AcpSession {
  private constructor(
    private readonly child: ReturnType<typeof spawn>,
    private readonly connection: ClientConnection,
    private readonly active: ActiveSession,
    private readonly pending: Map<string, (outcome: RequestPermissionOutcome) => void>,
    private readonly guard: <T>(work: Promise<T>) => Promise<T>,
    private readonly handlers: AcpHandlers,
    private options: ChatConfigOption[],
  ) {}

  /** The agent's settings, as last reported. */
  get config(): ChatConfigOption[] {
    return this.options;
  }

  /** Changes one setting, for example the model, and returns the settings as they now are. */
  async setConfig(configId: string, value: string): Promise<ChatConfigOption[]> {
    const response = await this.guard(
      this.connection.agent.request(methods.agent.session.setConfigOption, {
        sessionId: this.active.sessionId,
        configId,
        value,
      }),
    );
    this.options = chatConfig(response.configOptions);
    return this.options;
  }

  static async start(command: AcpCommand, cwd: string, handlers: AcpHandlers): Promise<AcpSession> {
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
      if (params.update.sessionUpdate === "available_commands_update")
        handlers.commands?.(chatCommands(params.update.availableCommands));
    });
    const connection = app.connect(
      ndJsonStream(
        Writable.toWeb(child.stdin!),
        // Node types the web stream as `any`-chunked; ACP reads bytes.
        Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
      ),
    );
    try {
      await guard(
        connection.agent.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          // No file-system or terminal capabilities: the agent uses its own tools in its own cwd.
          clientCapabilities: {},
          clientInfo: { name: "kairo", version: "0.1.0" },
        }),
      );
      const active = await guard(connection.agent.buildSession(cwd).start());
      return new AcpSession(
        child,
        connection,
        active,
        pending,
        guard,
        handlers,
        chatConfig(active.newSessionResponse.configOptions),
      );
    } catch (error) {
      connection.close();
      child.kill();
      throw error;
    }
  }

  /** Sends one user message and resolves with why the agent stopped, once its reply is complete. */
  async prompt(text: string): Promise<string> {
    let buffer = "";
    const flush = () => {
      if (buffer) this.handlers.item("agent", buffer);
      buffer = "";
    };
    const turn = this.active.prompt(text);
    // A rejected prompt never reaches the update queue, so watch it separately.
    const failed = turn.then(
      () => new Promise<never>(() => {}),
      (error: unknown) => Promise.reject(error),
    );
    failed.catch(() => {});
    for (;;) {
      const message = await this.guard(Promise.race([this.active.nextUpdate(), failed]));
      if (message.kind === "stop") {
        flush();
        return message.stopReason;
      }
      const update = message.update;
      if (update.sessionUpdate === "agent_message_chunk") {
        if (update.content.type === "text") {
          buffer += update.content.text;
          this.handlers.delta(update.content.text);
        }
      } else if (update.sessionUpdate === "config_option_update") {
        this.options = chatConfig(update.configOptions);
        this.handlers.config?.(this.options);
      } else if (update.sessionUpdate === "tool_call") {
        flush();
        this.handlers.item("tool_call", update.title);
      }
    }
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
      .notify(methods.agent.session.cancel, { sessionId: this.active.sessionId })
      .catch(() => {});
  }

  close(): void {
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

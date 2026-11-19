import { connect, type Socket } from "node:net";
import { createInterface } from "node:readline";
import {
  DAEMON_PROTOCOL_VERSION,
  type DaemonIdentity,
  type Hello,
  type HelloReply,
} from "./protocol.js";

export type DaemonClient = {
  daemon: DaemonIdentity;
  request<T = unknown>(method: string, args?: unknown[]): Promise<T>;
  /** Settles when the connection ends, for whatever reason. */
  closed: Promise<void>;
  close(): void;
};

/** A daemon that answered the hello but refused it; `daemon` says which one it was. */
export class DaemonRefusedError extends Error {
  constructor(
    message: string,
    readonly daemon?: DaemonIdentity,
  ) {
    super(message);
  }
}

/** Connects to the daemon, says hello and resolves once it has been accepted. */
export function connectDaemon(options: {
  socketPath: string;
  token: string;
  clientId: string;
  version?: number;
  onEvent?(event: string, payload: unknown): void;
  timeoutMs?: number;
}): Promise<DaemonClient> {
  return new Promise((resolve, reject) => {
    const socket: Socket = connect(options.socketPath);
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    // The interface repeats its input's errors; the socket handler below deals with them.
    lines.on("error", () => {});
    const pending = new Map<
      number,
      { resolve(value: unknown): void; reject(error: Error): void }
    >();
    let next = 0;
    let greeted = false;
    const timer = setTimeout(
      () => fail(new Error("The daemon did not answer in time.")),
      options.timeoutMs ?? 5_000,
    );
    const closed = new Promise<void>((done) => socket.once("close", () => done()));
    const fail = (error: Error) => {
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };
    socket.on("error", (error) => (greeted ? undefined : fail(error)));
    socket.once("close", () => {
      for (const call of pending.values()) call.reject(new Error("The daemon connection closed."));
      pending.clear();
      if (!greeted) fail(new Error("The daemon closed the connection."));
    });
    lines.on("line", (line) => {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!greeted) {
        const reply = message as HelloReply;
        if (reply.type !== "hello") return;
        clearTimeout(timer);
        if (!reply.ok) return fail(new DaemonRefusedError(reply.error, reply.daemon));
        greeted = true;
        resolve({
          daemon: reply.daemon,
          closed,
          close: () => socket.destroy(),
          request: <T>(method: string, args: unknown[] = []) =>
            new Promise<T>((done, failed) => {
              const id = ++next;
              pending.set(id, { resolve: done as (value: unknown) => void, reject: failed });
              socket.write(`${JSON.stringify({ id, method, args })}\n`);
            }),
        });
        return;
      }
      if (typeof message.event === "string")
        return options.onEvent?.(message.event, message.payload);
      if (typeof message.id !== "number") return;
      const call = pending.get(message.id);
      if (!call) return;
      pending.delete(message.id);
      if (typeof message.error === "string") call.reject(new Error(message.error));
      else call.resolve(message.result);
    });
    socket.once("connect", () => {
      const hello: Hello = {
        type: "hello",
        version: options.version ?? DAEMON_PROTOCOL_VERSION,
        token: options.token,
        clientId: options.clientId,
      };
      socket.write(`${JSON.stringify(hello)}\n`);
    });
  });
}

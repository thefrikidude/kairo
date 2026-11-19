import { timingSafeEqual } from "node:crypto";
import { chmod, unlink } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import type { DesktopRequest } from "../index.js";
import { parseRequest } from "../request-protocol.js";
import { readLines } from "./line-reader.js";
import {
  DAEMON_PROTOCOL_VERSION,
  MAX_LINE_BYTES,
  type DaemonIdentity,
  type Hello,
  type HelloReply,
} from "./protocol.js";

/** A client that is this far behind on events is dropped rather than letting memory grow. */
const MAX_BUFFERED_BYTES = 32 * 1024 * 1024;
const HELLO_TIMEOUT_MS = 5_000;
/** macOS cannot bind a Unix socket whose path is longer than this. */
const MAX_SOCKET_PATH = 103;

export type DaemonServer = {
  /** Sends an event to every connected client. */
  broadcast(event: string, payload: unknown): void;
  clients(): number;
  /** Stops listening, drops clients and removes the socket this server created. */
  close(): Promise<void>;
};

const sameToken = (given: string, expected: string): boolean => {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * Serves the desktop protocol (JSON lines) on a Unix socket, to any number of clients. A client
 * must open with a hello that carries the token and a protocol version this daemon speaks; after
 * that it sends requests and gets their results, and every client gets every event. The caller
 * must hold the state directory's ownership: a stale socket file left at the path is replaced.
 */
export async function startDaemonServer(options: {
  socketPath: string;
  token: string;
  identity: DaemonIdentity;
  dispatch(request: DesktopRequest): Promise<unknown>;
  /** A client asked the daemon to stop; reply has been sent. */
  onShutdown(): void;
}): Promise<DaemonServer> {
  if (Buffer.byteLength(options.socketPath) > MAX_SOCKET_PATH)
    throw new Error(
      `The socket path is too long for this system (${options.socketPath.length} characters): set KAIRO_STATE_DIR to a shorter folder.`,
    );
  const authed = new Set<Socket>();
  const all = new Set<Socket>();
  const write = (socket: Socket, value: unknown): void => {
    if (socket.destroyed) return;
    if (socket.writableLength > MAX_BUFFERED_BYTES) {
      socket.destroy();
      return;
    }
    socket.write(`${JSON.stringify(value)}\n`);
  };

  const server: Server = createServer((socket) => {
    all.add(socket);
    // A client that goes away mid-write must not take the daemon down.
    socket.on("error", () => {});
    socket.on("close", () => {
      all.delete(socket);
      authed.delete(socket);
    });
    const hello = setTimeout(() => socket.destroy(), HELLO_TIMEOUT_MS);
    socket.on("close", () => clearTimeout(hello));
    let greeted = false;
    const handle = (line: string): void => {
      if (!greeted) {
        clearTimeout(hello);
        const reply = greet(line, options);
        write(socket, reply);
        if (!reply.ok) return void socket.end();
        greeted = true;
        authed.add(socket);
        return;
      }
      const request = parseRequest(line);
      if (!request) return refuse(socket, line);
      void options.dispatch(request).then(
        (result) => {
          write(socket, { id: request.id, result });
          if (request.method === "shutdown") options.onShutdown();
        },
        (error: unknown) =>
          write(socket, {
            id: request.id,
            error: error instanceof Error ? error.message : String(error),
          }),
      );
    };
    readLines(
      socket,
      MAX_LINE_BYTES,
      (line) => {
        // Nothing a peer sends may throw out of here: that would end the daemon for everyone.
        try {
          handle(line);
        } catch {
          socket.destroy();
        }
      },
      () => socket.destroy(),
    );
  });

  // The socket is created owner-only from the start, with no window where it is more open.
  const umask = process.umask(0o177);
  try {
    // The caller holds ownership, so whatever sits at the path is a leftover.
    await unlink(options.socketPath).catch(() => {});
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } finally {
    process.umask(umask);
  }
  await chmod(options.socketPath, 0o600).catch(() => {});

  return {
    broadcast: (event, payload) => {
      for (const socket of authed) write(socket, { event, payload });
    },
    clients: () => authed.size,
    close: async () => {
      for (const socket of all) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      // close() removes the path it bound; this server created it, so that is its own to remove.
    },
  };
}

/** Answers a request that could not be run, so the caller is not left waiting for it. */
function refuse(socket: Socket, line: string): void {
  let id: unknown;
  try {
    id = (JSON.parse(line) as { id?: unknown } | null)?.id;
  } catch {
    return;
  }
  if (Number.isSafeInteger(id) && !socket.destroyed)
    socket.write(
      `${JSON.stringify({ id, error: "That request is not one the daemon accepts." })}\n`,
    );
}

function greet(line: string, options: { token: string; identity: DaemonIdentity }): HelloReply {
  let hello: Partial<Hello> | null;
  try {
    hello = JSON.parse(line) as Partial<Hello> | null;
  } catch {
    return { type: "hello", ok: false, error: "The first message must be a hello." };
  }
  if (!hello || hello.type !== "hello" || typeof hello.token !== "string")
    return { type: "hello", ok: false, error: "The first message must be a hello." };
  if (!sameToken(hello.token, options.token))
    return { type: "hello", ok: false, error: "The token was not accepted." };
  // A client that speaks another version is told this daemon's identity, so it can decide whether
  // to replace the daemon (when idle) or to carry on with what both understand.
  if (hello.version !== DAEMON_PROTOCOL_VERSION)
    return {
      type: "hello",
      ok: false,
      error: `This daemon speaks protocol ${DAEMON_PROTOCOL_VERSION}, not ${String(hello.version)}.`,
      daemon: options.identity,
    };
  return { type: "hello", ok: true, daemon: options.identity };
}

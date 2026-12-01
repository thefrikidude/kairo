import { join } from "node:path";

/**
 * The wire version between a client and the daemon. A daemon outlives app updates, so a client
 * newer than its daemon must not assume features the daemon lacks: when this changes, say in a
 * comment what the new version added, and gate the client's use of it on the daemon's version.
 */
// 2: chats replace workspaces. A chat names its project in `projectPath` (no `repositoryPath` or
// `chat` flag), and `session:new` takes a chat id instead of a folder.
// 3: agent terminal sessions removed (`session:*` methods and session fields on bootstrap).
export const DAEMON_PROTOCOL_VERSION = 3;

/** Exit code of a daemon that found another one already running, so a supervisor does not retry. */
export const EXIT_ALREADY_RUNNING = 75;

export type DaemonIdentity = {
  pid: number;
  /** Milliseconds since the epoch. */
  startedAt: number;
  /** Random per start; tells two daemons with the same pid apart. */
  nonce: string;
  protocol: number;
  appVersion: string;
};

export type Hello = { type: "hello"; version: number; token: string; clientId: string };
export type HelloReply =
  | { type: "hello"; ok: true; daemon: DaemonIdentity }
  | { type: "hello"; ok: false; error: string; daemon?: DaemonIdentity };

/** A frame that can never be a real message is cut off here, so a stray client cannot fill memory. */
export const MAX_LINE_BYTES = 8 * 1024 * 1024;

/** Where a client finds the daemon: a socket, and the token file that opens it. */
export const daemonPaths = (directory: string) => ({
  socket: join(directory, "daemon.sock"),
  token: join(directory, "daemon.token"),
  lock: join(directory, "daemon.lock"),
  log: join(directory, "daemon.log"),
});

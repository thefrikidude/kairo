/**
 * The wire version between a client and the daemon. A daemon outlives app updates, so a client
 * newer than its daemon must not assume features the daemon lacks: when this changes, say in a
 * comment what the new version added, and gate the client's use of it on the daemon's version.
 */
export const DAEMON_PROTOCOL_VERSION = 1;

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

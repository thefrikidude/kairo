import { execFile, spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { connectDaemon, DaemonRefusedError, type DaemonClient } from "../backend/daemon/client.js";
import { daemonPaths, EXIT_ALREADY_RUNNING } from "../backend/daemon/protocol.js";
import type { RespawnThrottle } from "../backend/daemon/respawn-throttle.js";

export type LaunchOptions = {
  /** The state directory the daemon owns. */
  directory: string;
  /** The daemon's entry file and the program that runs it. */
  entry: string;
  nodeExecutable: string;
  /** Identifies this build. A daemon from another build is replaced when it has nothing running. */
  build: string;
  throttle: RespawnThrottle;
  onEvent?(event: string, payload: unknown): void;
  /** How long a freshly started daemon may take to answer; a large database can take a while. */
  startTimeoutMs?: number;
  log?(message: string): void;
};

type Attempt = { client: DaemonClient } | { absent: true };

async function attempt(options: LaunchOptions, version?: number): Promise<Attempt> {
  const paths = daemonPaths(options.directory);
  let token: string;
  try {
    token = (await readFile(paths.token, "utf8")).trim();
  } catch {
    return { absent: true };
  }
  try {
    const client = await connectDaemon({
      socketPath: paths.socket,
      token,
      clientId: `app-${process.pid}`,
      version,
      onEvent: options.onEvent,
    });
    return { client };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Nothing is listening: the daemon is not running (a leftover token and socket are not one).
    if (code === "ENOENT" || code === "ECONNREFUSED") return { absent: true };
    // Something holds the socket and says nothing: a frozen daemon. It is not replaced, since it
    // may still own running agents, so the person is told which process to deal with.
    if (/did not answer in time/.test((error as Error).message)) {
      let pid: unknown;
      try {
        pid = (JSON.parse(readFileSync(paths.lock, "utf8")) as { pid?: unknown }).pid;
      } catch {
        // No readable lock; the message goes without a process number.
      }
      throw new Error(
        `The Kairo backend${pid ? ` (process ${String(pid)})` : ""} is running but not responding. ` +
          `Stop it${pid ? ` with "kill -9 ${String(pid)}"` : ""} and open Kairo again.`,
      );
    }
    throw error;
  }
}

/** Asks a daemon to stop when nothing would be lost, and waits until it has let go of the directory. */
async function replaceIfIdle(client: DaemonClient, options: LaunchOptions): Promise<boolean> {
  const status = await client.request<{ busy: boolean }>("daemon:status").catch(() => undefined);
  if (!status || status.busy) return false;
  await client.request("shutdown").catch(() => {});
  await Promise.race([client.closed, new Promise((resolve) => setTimeout(resolve, 10_000))]);
  const lock = daemonPaths(options.directory).lock;
  for (let wait = 0; wait < 100; wait++) {
    if (
      !(await stat(lock).then(
        () => true,
        () => false,
      ))
    )
      return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

/**
 * Connects to the daemon for this state directory, starting it first when it is not running. The
 * daemon is started detached, so it keeps running when the app quits. One that was built from
 * other code is used as it is while it has work in progress (the protocol is the same), and
 * replaced as soon as it is idle.
 */
export async function connectOrStart(options: LaunchOptions): Promise<DaemonClient> {
  let first: Attempt;
  try {
    first = await attempt(options);
  } catch (error) {
    // It answered but speaks another protocol: it can only be asked, in its own version, to stop.
    if (!(error instanceof DaemonRefusedError) || !error.daemon) throw error;
    const older = await attempt(options, error.daemon.protocol);
    if (!("client" in older) || !(await replaceIfIdle(older.client, options)))
      throw new Error(
        "An older Kairo backend is still running work. Stop its agents or wait for them to finish, then open Kairo again.",
      );
    return start(options);
  }
  if ("client" in first) {
    if (first.client.daemon.appVersion === options.build) return first.client;
    if (await replaceIfIdle(first.client, options)) return start(options);
    options.log?.("The running backend is from another build and busy, so it is kept for now.");
    return first.client;
  }
  return start(options);
}

async function start(options: LaunchOptions): Promise<DaemonClient> {
  const admission = options.throttle.admit();
  if (!admission.allowed)
    throw new Error(
      `The Kairo backend keeps stopping. Trying again in ${Math.ceil(admission.retryAfterMs / 1000)} seconds.`,
    );
  const paths = daemonPaths(options.directory);
  const log = openSync(paths.log, "a", 0o600);
  const child = spawn(options.nodeExecutable, [options.entry], {
    cwd: process.cwd(),
    detached: true,
    stdio: ["ignore", log, log],
    env: { ...process.env, KAIRO_STATE_DIR: options.directory, KAIRO_APP_VERSION: options.build },
  });
  closeSync(log);
  let exit: number | null | undefined;
  child.once("exit", (code) => (exit = code));
  child.once("error", () => (exit = -1));
  // The daemon belongs to nobody once it runs: not to this process, and not to its quit.
  child.unref();
  const deadline = Date.now() + (options.startTimeoutMs ?? 90_000);
  while (Date.now() < deadline) {
    const result = await attempt(options).catch(() => ({ absent: true }) as Attempt);
    if ("client" in result) return result.client;
    // Exit 75 means another daemon already owns the directory: it is the one to connect to.
    if (exit !== undefined && exit !== EXIT_ALREADY_RUNNING && exit !== 0)
      throw new Error(`The Kairo backend could not start.\n${tail(paths.log)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`The Kairo backend did not start in time.\n${tail(paths.log)}`);
}

function tail(file: string): string {
  try {
    return readFileSync(file, "utf8").split("\n").slice(-8).join("\n").trim();
  } catch {
    return "";
  }
}

/**
 * Stops the daemon that holds the state directory without asking it to, for when the app has no
 * connection to ask over (it is still reconnecting) and the person chose to stop everything. The
 * pid comes from the ownership lock, so it is checked to still be a daemon before it is signalled.
 */
export async function stopDaemonProcess(directory: string, entry: string): Promise<boolean> {
  let pid: unknown;
  try {
    pid = (JSON.parse(await readFile(daemonPaths(directory).lock, "utf8")) as { pid?: unknown })
      .pid;
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || (pid as number) <= 1) return false;
  const target = pid as number;
  const command = await new Promise<string>((resolve) =>
    execFile("ps", ["-o", "command=", "-p", String(target)], (error, out) =>
      resolve(error ? "" : out),
    ),
  );
  // A recycled pid belongs to something else; only this daemon's own entry file is stopped.
  if (!command.includes(entry)) return false;
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    try {
      process.kill(target, signal);
    } catch {
      return true;
    }
    // A stopped (SIGSTOP) process only dies to SIGKILL, so the first signal gets a short grace.
    for (let wait = 0; wait < 30; wait++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      try {
        process.kill(target, 0);
      } catch {
        return true;
      }
    }
  }
  return false;
}

import { randomBytes } from "node:crypto";
import { link, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { EXIT_ALREADY_RUNNING } from "./protocol.js";

/** Who holds the state directory. Written to the lock file. */
export type Owner = { pid: number; nonce: string; startedAt: number };

/** Thrown when another daemon owns the directory, or when it cannot be told whether one does. */
export class AlreadyRunningError extends Error {
  readonly exitCode = EXIT_ALREADY_RUNNING;
}

/** A lock younger than this, held by a live process, is a daemon that is still starting. */
const STARTING_GRACE_MS = 30_000;

type Probe = "connected" | "dead" | "unknown";

/**
 * Whether anything is serving the socket. Only a connection proves it is: a refusal or a missing
 * file proves nothing is. A timeout or any other error proves neither, so it is "unknown", which
 * must never be treated as dead (that would take over a daemon that is still serving).
 */
export function probeSocket(socketPath: string, timeoutMs = 1500): Promise<Probe> {
  return new Promise((resolve) => {
    const socket = connect(socketPath);
    const done = (result: Probe) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => done("unknown"), timeoutMs);
    socket.once("connect", () => done("connected"));
    socket.once("error", (error: NodeJS.ErrnoException) =>
      done(error.code === "ECONNREFUSED" || error.code === "ENOENT" ? "dead" : "unknown"),
    );
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but is not ours.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function readOwner(lockPath: string): Promise<Owner | undefined> {
  try {
    const value = JSON.parse(await readFile(lockPath, "utf8")) as Partial<Owner>;
    return typeof value.pid === "number" && typeof value.nonce === "string"
      ? { pid: value.pid, nonce: value.nonce, startedAt: value.startedAt ?? 0 }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Takes ownership of a state directory, so only one daemon runs against it. The lock file is made
 * under a private name and then linked into place: linking fails if the name exists, so a starting
 * daemon can never replace a healthy one. A leftover lock is replaced, with one rename (never
 * delete-then-create, which leaves a gap), only once its owner is shown to be gone. Nothing here
 * removes a lock it did not create.
 */
export async function acquireOwnership(
  directory: string,
  socketPath: string,
): Promise<{ owner: Owner; release(): Promise<void> }> {
  const lockPath = join(directory, "daemon.lock");
  const mine: Owner = {
    pid: process.pid,
    nonce: randomBytes(8).toString("hex"),
    startedAt: Date.now(),
  };
  // A name outside the lock's own, so nothing else mistakes it for the lock.
  const scratch = join(directory, `.p${randomBytes(6).toString("hex")}`);
  await writeFile(scratch, JSON.stringify(mine), { mode: 0o600 });
  const discard = () => unlink(scratch).catch(() => {});
  try {
    try {
      await link(scratch, lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await replaceLeftover(lockPath, scratch, socketPath);
    }
    if ((await readOwner(lockPath))?.nonce !== mine.nonce)
      throw new AlreadyRunningError("Another Kairo backend took over the state directory first.");
  } catch (error) {
    await discard();
    throw error;
  }
  await discard();
  return {
    owner: mine,
    release: async () => {
      if ((await readOwner(lockPath))?.nonce === mine.nonce) await unlink(lockPath).catch(() => {});
    },
  };
}

async function replaceLeftover(lockPath: string, scratch: string, socketPath: string) {
  const incumbent = await readOwner(lockPath);
  const probe = await probeSocket(socketPath);
  if (probe === "connected")
    throw new AlreadyRunningError(
      `A Kairo backend (process ${incumbent?.pid ?? "unknown"}) already owns this state directory.`,
    );
  if (probe === "unknown")
    throw new AlreadyRunningError(
      "Could not tell whether another Kairo backend owns this state directory, so none was started.",
    );
  // Nothing answers. That is a daemon that has not bound yet, or one that is gone.
  const age =
    Date.now() -
    (await stat(lockPath).then(
      (info) => info.mtimeMs,
      () => 0,
    ));
  if (incumbent && alive(incumbent.pid) && age < STARTING_GRACE_MS)
    throw new AlreadyRunningError(
      `A Kairo backend (process ${incumbent.pid}) is still starting on this state directory.`,
    );
  // Gone, or its process id has been reused long since (after a reboot, say). Check nobody took
  // the lock while we were looking, then replace it in one step.
  if ((await readOwner(lockPath))?.nonce !== incumbent?.nonce)
    throw new AlreadyRunningError("The state directory changed hands while it was being checked.");
  await rename(scratch, lockPath);
}

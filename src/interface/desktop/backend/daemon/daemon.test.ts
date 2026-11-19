import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { connectDaemon, DaemonRefusedError } from "./client.js";
import { acquireOwnership, AlreadyRunningError } from "./ownership.js";
import { DAEMON_PROTOCOL_VERSION } from "./protocol.js";

const entry = fileURLToPath(new URL("./daemon.js", import.meta.url));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A short state directory: Unix socket paths are limited to about 100 characters. */
const temp = () => mkdtemp(join(tmpdir(), "kd-"));

function start(directory: string): { child: ChildProcess; exited: Promise<number | null> } {
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, KAIRO_STATE_DIR: directory, KAIRO_NO_PROBE: "1" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr?.resume();
  return { child, exited: new Promise((resolve) => child.once("exit", resolve)) };
}

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let wait = 0; wait < 400; wait++) {
    if (await check()) return;
    await sleep(25);
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

test("a daemon serves several clients, refuses a second daemon, and cleans up when stopped", async () => {
  const directory = await temp();
  const first = start(directory);
  try {
    const socketPath = join(directory, "daemon.sock");
    await until(() => existsSync(join(directory, "daemon.token")), "the daemon to publish");
    const token = (await readFile(join(directory, "daemon.token"), "utf8")).trim();
    const events: string[][] = [[], []];
    const open = (index: number) =>
      connectDaemon({
        socketPath,
        token,
        clientId: `c${index}`,
        onEvent: (event) => events[index]!.push(event),
      });
    const [a, b] = await Promise.all([open(0), open(1)]);
    assert.equal(a.daemon.pid, first.child.pid);
    assert.equal(a.daemon.protocol, DAEMON_PROTOCOL_VERSION);

    // The same state, seen from two clients.
    const [one, two] = await Promise.all([
      a.request<object>("bootstrap"),
      b.request<object>("bootstrap"),
    ]);
    assert.deepEqual(one, two);

    // A second daemon on the same directory fails, says why, and leaves the first untouched.
    const second = start(directory);
    assert.equal(await second.exited, 75);
    assert.equal((await a.request<object>("bootstrap")) !== undefined, true);

    // A wrong token and a wrong version are both turned away, with a reason.
    await assert.rejects(
      connectDaemon({ socketPath, token: "nope", clientId: "x" }),
      (error: Error) => error instanceof DaemonRefusedError && /token/.test(error.message),
    );
    await assert.rejects(
      connectDaemon({ socketPath, token, clientId: "x", version: 999 }),
      (error: Error) =>
        error instanceof DaemonRefusedError && /protocol/.test(error.message) && !!error.daemon,
    );

    await a.request("shutdown");
    assert.equal(await first.exited, 0);
    assert.equal(existsSync(join(directory, "daemon.lock")), false);
    assert.equal(existsSync(socketPath), false);
    await b.closed;
  } finally {
    first.child.kill("SIGKILL");
    await rm(directory, { recursive: true, force: true });
  }
});

test("a lock left by a daemon that died is replaced, and one held by a live daemon is not", async () => {
  const directory = await temp();
  const socketPath = join(directory, "daemon.sock");
  try {
    // A leftover: its process is gone and nothing answers on the socket.
    await writeFile(
      join(directory, "daemon.lock"),
      JSON.stringify({ pid: 2 ** 22 + 12345, nonce: "dead", startedAt: 1 }),
    );
    const taken = await acquireOwnership(directory, socketPath);
    assert.notEqual(taken.owner.nonce, "dead");
    // While it is held, a second claim is refused (nothing is serving yet, so it counts as starting).
    await assert.rejects(acquireOwnership(directory, socketPath), AlreadyRunningError);
    await taken.release();
    assert.equal(existsSync(join(directory, "daemon.lock")), false);

    // Something that is serving the socket is an owner, whatever the lock says.
    await writeFile(
      join(directory, "daemon.lock"),
      JSON.stringify({ pid: 2 ** 22 + 12345, nonce: "other", startedAt: 1 }),
    );
    const listener = createServer().listen(socketPath);
    await new Promise((resolve) => listener.once("listening", resolve));
    await assert.rejects(acquireOwnership(directory, socketPath), /already owns/);
    assert.equal(JSON.parse(await readFile(join(directory, "daemon.lock"), "utf8")).nonce, "other");
    listener.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a daemon that was killed leaves a lock and a socket, and the next one starts over them", async () => {
  const directory = await temp();
  const first = start(directory);
  let second: ReturnType<typeof start> | undefined;
  try {
    await until(() => existsSync(join(directory, "daemon.token")), "the daemon to publish");
    first.child.kill("SIGKILL");
    await first.exited;
    assert.equal(existsSync(join(directory, "daemon.lock")), true);
    second = start(directory);
    const token = async () => (await readFile(join(directory, "daemon.token"), "utf8")).trim();
    let client: Awaited<ReturnType<typeof connectDaemon>> | undefined;
    await until(async () => {
      try {
        client = await connectDaemon({
          socketPath: join(directory, "daemon.sock"),
          token: await token(),
          clientId: "c",
        });
        return true;
      } catch {
        return false;
      }
    }, "the second daemon");
    assert.equal(client?.daemon.pid, second.child.pid);
    await client?.request("shutdown");
    assert.equal(await second.exited, 0);
  } finally {
    first.child.kill("SIGKILL");
    second?.child.kill("SIGKILL");
    await rm(directory, { recursive: true, force: true });
  }
});

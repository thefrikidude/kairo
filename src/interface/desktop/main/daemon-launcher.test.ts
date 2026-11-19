import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { RespawnThrottle } from "../backend/daemon/respawn-throttle.js";
import { connectOrStart, stopDaemonProcess, type LaunchOptions } from "./daemon-launcher.js";

const entry = fileURLToPath(new URL("../backend/daemon/daemon.js", import.meta.url));

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "kl-"));
  // The daemon reads this directory from its environment, so tests use their own.
  const options = (build: string): LaunchOptions => ({
    directory,
    entry,
    nodeExecutable: process.execPath,
    build,
    throttle: new RespawnThrottle(),
  });
  const cleanup = async () => {
    try {
      process.kill(
        JSON.parse(await readFile(join(directory, "daemon.lock"), "utf8")).pid,
        "SIGKILL",
      );
    } catch {
      /* already gone */
    }
    await rm(directory, { recursive: true, force: true });
  };
  return { directory, options, cleanup };
}

test("the daemon is started when it is not running, and shared when it is", async () => {
  process.env.KAIRO_NO_PROBE = "1";
  const { options, cleanup } = await setup();
  try {
    const a = await connectOrStart(options("build-1"));
    const b = await connectOrStart(options("build-1"));
    assert.equal(a.daemon.pid, b.daemon.pid);
    assert.notEqual(a.daemon.pid, process.pid);
    a.close();
    b.close();
    // Closing the clients does not stop it: it is detached and still answers.
    const c = await connectOrStart(options("build-1"));
    assert.equal(c.daemon.pid, a.daemon.pid);
    c.close();
  } finally {
    await cleanup();
  }
});

test("a daemon from another build is replaced while idle", async () => {
  process.env.KAIRO_NO_PROBE = "1";
  const { directory, options, cleanup } = await setup();
  try {
    const old = await connectOrStart(options("build-1"));
    const fresh = await connectOrStart(options("build-2"));
    assert.notEqual(fresh.daemon.pid, old.daemon.pid);
    assert.equal(fresh.daemon.appVersion, "build-2");
    assert.equal(existsSync(join(directory, "daemon.lock")), true);
    fresh.close();
  } finally {
    await cleanup();
  }
});

test("a daemon that cannot start reports why, and starts are limited", async () => {
  const { directory, options, cleanup } = await setup();
  try {
    const broken = { ...options("b"), entry: join(directory, "missing.js"), startTimeoutMs: 5000 };
    await assert.rejects(connectOrStart(broken), /could not start/);
    const limited = { ...broken, throttle: new RespawnThrottle(0) };
    await assert.rejects(connectOrStart(limited), /keeps stopping/);
  } finally {
    await cleanup();
  }
});

test("a daemon is stopped by its lock's pid, even when frozen, and only if it is a daemon", async () => {
  const directory = await mkdtemp(join(tmpdir(), "kl-"));
  const daemonEntry = join(directory, "daemon.js");
  const lock = join(directory, "daemon.lock");
  try {
    // A process whose command line names the entry, standing in for a daemon.
    const stand = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", daemonEntry], {
      stdio: "ignore",
    });
    await writeFile(lock, JSON.stringify({ pid: stand.pid }));
    process.kill(stand.pid!, "SIGSTOP");
    assert.equal(await stopDaemonProcess(directory, daemonEntry), true);
    assert.throws(() => process.kill(stand.pid!, 0));

    // A recycled pid (here this very process, which is not a daemon) is left alone.
    await writeFile(lock, JSON.stringify({ pid: process.pid }));
    assert.equal(await stopDaemonProcess(directory, daemonEntry), false);
    process.kill(process.pid, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

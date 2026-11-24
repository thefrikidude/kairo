import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

async function loadBundleHelpers() {
  try {
    const [bundleMod, protoMod] = await Promise.all([
      import(new URL("../../dist/infrastructure/boxes/linux-daemon-bundle.js", import.meta.url)),
      import(new URL("../../dist/interface/desktop/backend/daemon/protocol.js", import.meta.url)),
    ]);
    return { ...bundleMod, ...protoMod };
  } catch {
    throw new Error(
      "Compiled dist/ modules are missing. Run `pnpm build && pnpm desktop:build && pnpm daemon:bundle:linux` first.",
    );
  }
}

function readFlagValue(argv, index, flag) {
  const value = argv[index + 1];
  if (!value || value.startsWith("-")) {
    throw new Error(`Missing value for ${flag}.`);
  }
  return value;
}

function parseArgs(argv) {
  const result = {
    arch: process.arch === "arm64" ? "arm64" : "x64",
    bundleDir: resolve(repoRoot, "out/daemon-bundles"),
    runtimeImage: process.env.KAIRO_LINUX_RUNTIME_IMAGE || "debian:bookworm-slim",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--arch") {
      result.arch = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg === "--bundle-dir") {
      result.bundleDir = resolve(readFlagValue(argv, i, arg));
      i += 1;
    } else if (arg === "--runtime-image") {
      result.runtimeImage = readFlagValue(argv, i, arg);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}.`);
    }
  }
  return result;
}

const {
  DAEMON_PROTOCOL_VERSION,
  bundleArchiveName,
  dockerPlatformForTarget,
  resolveLinuxBundleTarget,
} = await loadBundleHelpers();

const args = parseArgs(process.argv.slice(2));
const target = resolveLinuxBundleTarget("linux", args.arch);
const dockerPlatform = dockerPlatformForTarget(target);
const archivePath = join(args.bundleDir, bundleArchiveName(target));
try {
  await stat(archivePath);
} catch {
  throw new Error(
    `Missing bundle archive at ${archivePath}. Run \`pnpm daemon:bundle:linux\` first.`,
  );
}

const probeScript = `
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { createInterface } from "node:readline";

const PROTOCOL = ${DAEMON_PROTOCOL_VERSION};
const EXPECTED_TARGET = ${JSON.stringify(target)};
const STATE_DIR = "/tmp/kairo-state";
const REPO_DIR = "/tmp/demo-repo";

const manifest = JSON.parse(await readFile("/opt/kairo-daemon/manifest.json", "utf8"));
assert.equal(manifest.target, EXPECTED_TARGET);
assert.equal(manifest.protocolVersion, PROTOCOL);

// Invoke through a symlinked bundle path to verify physical-path canonicalization.
await symlink("/opt/kairo-daemon", "/opt/kairo-daemon-link");

await mkdir(STATE_DIR, { recursive: true, mode: 0o700 });
await mkdir(REPO_DIR, { recursive: true });
const git = (cmdArgs) =>
  execFileSync("git", cmdArgs, { cwd: REPO_DIR, stdio: ["ignore", "pipe", "pipe"] });
git(["init", "-b", "main"]);
git(["config", "user.name", "Kairo Probe"]);
git(["config", "user.email", "probe@kairo.test"]);
await writeFile(REPO_DIR + "/README.md", "# Linux Daemon Box\\n");
git(["add", "README.md"]);
git(["commit", "-m", "initial"]);

// Start the daemon with SHELL deliberately unset to prove Linux /bin/bash fallback.
const env = { ...process.env, KAIRO_STATE_DIR: STATE_DIR, KAIRO_APP_VERSION: manifest.appVersion };
delete env.SHELL;
const daemonProc = spawn("/opt/kairo-daemon-link/bin/kairo-daemon", [], {
  env,
  stdio: ["ignore", "pipe", "pipe"],
});
let stderr = "";
let exitedInfo = null;
daemonProc.stderr.on("data", (chunk) => {
  stderr += chunk.toString();
});
const daemonExited = new Promise((done) =>
  daemonProc.once("exit", (code, sig) => {
    exitedInfo = { code, sig };
    done(exitedInfo);
  }),
);

const sockPath = STATE_DIR + "/daemon.sock";
const tokenPath = STATE_DIR + "/daemon.token";
const lockPath = STATE_DIR + "/daemon.lock";

async function waitFor(fn, label, { timeoutMs = 15_000, failOnDaemonExit = true } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    if (failOnDaemonExit && exitedInfo) {
      throw new Error(
        "Daemon exited prematurely while waiting for " +
          label +
          " (" +
          JSON.stringify(exitedInfo) +
          ")\\nDaemon stderr:\\n" +
          stderr,
      );
    }
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(
    "Timed out waiting for " +
      label +
      (lastErr ? ": " + lastErr.message : "") +
      "\\nDaemon stderr:\\n" +
      stderr,
  );
}

const token = await waitFor(async () => {
  const text = (await readFile(tokenPath, "utf8")).trim();
  return text.length > 0 ? text : undefined;
}, "daemon.token");

const sockMode = (await stat(sockPath)).mode & 0o777;
const tokenMode = (await stat(tokenPath)).mode & 0o777;
assert.equal(sockMode, 0o600, "daemon.sock must be 0600");
assert.equal(tokenMode, 0o600, "daemon.token must be 0600");
await stat(lockPath);

function openClient(sendToken, onEvent) {
  return new Promise((resolveClient, rejectClient) => {
    const socket = connect(sockPath);
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    lines.on("error", () => {});
    const pending = new Map();
    let nextId = 0;
    let greeted = false;
    const failAll = (err) => {
      for (const call of pending.values()) call.rej(err);
      pending.clear();
      if (!greeted) rejectClient(err);
    };
    socket.on("error", (err) => failAll(err));
    socket.once("close", () => failAll(new Error("Daemon socket closed unexpectedly.")));
    lines.on("line", (line) => {
      const msg = JSON.parse(line);
      if (!greeted) {
        greeted = true;
        if (!msg.ok) {
          socket.destroy();
          resolveClient({ ok: false, reply: msg });
          return;
        }
        resolveClient({
          ok: true,
          reply: msg,
          close: () => socket.destroy(),
          request: (method, reqArgs = []) =>
            new Promise((res, rej) => {
              const id = ++nextId;
              pending.set(id, { res, rej });
              socket.write(JSON.stringify({ id, method, args: reqArgs }) + "\\n");
            }),
        });
        return;
      }
      if (typeof msg.event === "string") return onEvent?.(msg.event, msg.payload);
      const call = pending.get(msg.id);
      if (!call) return;
      pending.delete(msg.id);
      if (typeof msg.error === "string") call.rej(new Error(msg.error));
      else call.res(msg.result);
    });
    socket.once("connect", () => {
      socket.write(
        JSON.stringify({ type: "hello", version: PROTOCOL, token: sendToken, clientId: "linux-e2e" }) +
          "\\n",
      );
    });
  });
}

// 1. Wrong token must be refused.
const bad = await openClient("wrong-token");
assert.equal(bad.ok, false);
assert.match(bad.reply.error, /token/i);

// 2. Correct token connects cleanly.
let terminalBuffer = "";
const client = await openClient(token, (event, payload) => {
  if (event === "terminal:data" && payload && typeof payload.data === "string") {
    terminalBuffer += payload.data;
  }
});
assert.equal(client.ok, true);
assert.equal(client.reply.daemon.protocol, PROTOCOL);
assert.equal(client.reply.daemon.appVersion, manifest.appVersion);

// 3. Bootstrap + SQLite persistence (better-sqlite3).
const boot = await client.request("bootstrap");
assert.ok(Array.isArray(boot.workspaces));
await stat(STATE_DIR + "/sessions.sqlite");

const status = await client.request("daemon:status");
assert.equal(status.terminalsRunning, 0);

// 4. Open project + create folder workspace in Linux Git repo.
await client.request("workspace:open", [REPO_DIR]);
const created = await client.request("workspace:create", [
  { project: REPO_DIR, name: "linux-box-ws", selection: { kind: "folder" } },
]);
const ws = created.workspaces.find((w) => w.name === "linux-box-ws");
assert.ok(ws, "workspace must be persisted in Linux SQLite");

// 5. Real PTY terminal via node-pty + default Linux /bin/bash shell.
// Use printf with a format placeholder so input echo alone cannot satisfy the assertion.
const terminal = await client.request("terminal:create", [ws.id]);
assert.ok(terminal?.id);
assert.equal(terminal.title, "bash", "default shell on Linux without SHELL must be bash");
const attached = await client.request("terminal:attach", [terminal.id]);
terminalBuffer += attached.buffer || "";
await client.request("terminal:write", [
  terminal.id,
  ${JSON.stringify("printf 'KAIRO_LINUX_%s:%s\\n' PTY_OK \"${BASH_VERSION:+BASH}\"\r")},
]);
await waitFor(
  () => terminalBuffer.includes("KAIRO_LINUX_PTY_OK:BASH"),
  "executed bash PTY output",
);

// 6. Git review + diff inside Linux container.
await writeFile(REPO_DIR + "/README.md", "# Linux Daemon Box\\nEdited inside sandbox\\n");
const review = await client.request("workspace:review", [ws.id, "working"]);
assert.ok(
  review.changes.some((f) => f.path === "README.md"),
  "workspace:review must report modified README.md",
);
const diff = await client.request("workspace:diff", [ws.id, "README.md", "working"]);
assert.match(diff.diff, /Edited inside sandbox/);

// 7. Close terminal (exercises stopTerminalTree + ps on Linux).
await client.request("terminal:close", [terminal.id]);
const afterClose = await client.request("daemon:status");
assert.equal(afterClose.terminalsRunning, 0);

// 8. Graceful shutdown cleans up socket, token, and lock.
await client.request("shutdown");
client.close();
const exit = await waitFor(
  async () => exitedInfo,
  "daemon exit",
  { failOnDaemonExit: false },
);
assert.equal(exit.code, 0, "daemon should exit 0 on shutdown");
await assert.rejects(stat(sockPath));
await assert.rejects(stat(tokenPath));
await assert.rejects(stat(lockPath));

console.log(JSON.stringify({
  ok: true,
  target: manifest.target,
  nodeVersion: manifest.nodeVersion,
  daemonPid: client.reply.daemon.pid,
  workspaceId: ws.id,
  terminalId: terminal.id,
  shellTitle: terminal.title,
  reviewChanges: review.changes.map((f) => f.path),
}));
`;

const workDir = await mkdtemp(join(tmpdir(), "kairo-linux-e2e-"));
const containerName = `kairo-daemon-e2e-${Date.now()}-${process.pid}`;
const cleanupContainer = () => {
  try {
    execFileSync("docker", ["rm", "-f", containerName], { stdio: "ignore" });
  } catch {
    // Container was never started or already removed.
  }
};
const onSignal = (signal) => {
  cleanupContainer();
  process.exit(signal === "SIGINT" ? 130 : 143);
};
process.once("SIGINT", onSignal);
process.once("SIGTERM", onSignal);

try {
  const probePath = join(workDir, "probe.mjs");
  await writeFile(probePath, probeScript);

  // Start a bare Debian container (--rm prevents orphaned stopped containers) with no Node or compilers.
  execFileSync(
    "docker",
    [
      "run",
      "-d",
      "--rm",
      "--name",
      containerName,
      "--platform",
      dockerPlatform,
      args.runtimeImage,
      "sleep",
      "300",
    ],
    { stdio: "inherit" },
  );

  // Install only git + procps (for Git review and stopTerminalTree's ps) and prove no build tools or system Node exist.
  execFileSync(
    "docker",
    [
      "exec",
      containerName,
      "sh",
      "-eu",
      "-c",
      [
        "apt-get update -qq",
        "apt-get install -y -qq --no-install-recommends git procps ca-certificates >/dev/null",
        "rm -rf /var/lib/apt/lists/*",
        'for tool in node python3 make g++; do if command -v "$tool" >/dev/null 2>&1; then echo "Unexpected host tool: $tool" >&2; exit 1; fi; done',
      ].join(" && "),
    ],
    { stdio: "inherit" },
  );

  execFileSync("docker", ["cp", archivePath, `${containerName}:/tmp/bundle.tar.gz`], {
    stdio: "inherit",
  });
  execFileSync("docker", ["cp", probePath, `${containerName}:/tmp/probe.mjs`], {
    stdio: "inherit",
  });

  const output = execFileSync(
    "docker",
    [
      "exec",
      containerName,
      "sh",
      "-eu",
      "-c",
      "mkdir -p /opt && tar -C /opt -xzf /tmp/bundle.tar.gz && /opt/kairo-daemon/bin/node /tmp/probe.mjs",
    ],
    { encoding: "utf8" },
  );

  const result = JSON.parse(output.trim().split("\n").pop());
  assert.equal(result.ok, true);
  console.log("Linux daemon bundle E2E passed:", result);
} finally {
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
  cleanupContainer();
  await rm(workDir, { recursive: true, force: true });
}

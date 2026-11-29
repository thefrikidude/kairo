// Repeated terminal-desktop fixtures. Compare only compatible terminal-desktop revisions.
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, copyFile, realpath, rm } from "node:fs/promises";
import { tmpdir, cpus, platform, arch } from "node:os";
import { join, resolve, delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteTerminalSessionStore } from "../dist/infrastructure/persistence/sqlite-terminal-session-store.js";
import { GitWorkspaces } from "../dist/infrastructure/repository/git-workspaces.js";
const appRoot = resolve(process.argv[2] || process.cwd());
const output = resolve(
  process.env.KAIRO_BENCH_OUTPUT || join(tmpdir(), `kairo-benchmark-${Date.now()}`),
);
const count = Number(process.env.KAIRO_BENCH_RUNS || 3);
if (!Number.isInteger(count) || count < 1 || count > 10)
  throw new Error("Benchmark runs must be 1–10.");
const root = await realpath(await mkdtemp(join(tmpdir(), "kairo-benchmark-fixture-")));
await mkdir(output, { recursive: true });
const project = join(root, "project");
await mkdir(project);
await Promise.all(
  Array.from({ length: 100 }, (_, index) =>
    writeFile(join(project, `file-${index}.txt`), "Benchmark source\n"),
  ),
);
const git = (args) =>
  execFileSync("git", args, { cwd: project, stdio: ["ignore", "pipe", "pipe"] });
git(["init", "-b", "main"]);
git(["config", "user.name", "Benchmark"]);
git(["config", "user.email", "benchmark@example.test"]);
git(["add", "."]);
git(["commit", "-m", "Fixture"]);
const seed = join(root, "seed.sqlite");
const store = await SqliteTerminalSessionStore.open(seed);
const worktrees = new GitWorkspaces(join(root, "worktrees"));
for (let index = 0; index < 24; index += 1) {
  const tree = await worktrees.create(project, `kairo/benchmark-${index}`);
  const workspace = store.addChat({ ...tree, projectPath: tree.repositoryPath });
  const session = store.create(workspace.id, "codex");
  if (index === 0 && !process.env.KAIRO_BENCH_EMPTY) store.setActiveSession(session.id);
  store.rename(session.id, `Benchmark session ${index + 1}`);
}
store.close();
const bin = join(root, "bin"),
  history = join(root, "history");
await mkdir(bin);
await mkdir(history);
await writeFile(
  join(bin, "codex"),
  `#!${process.execPath}\n` +
    (await readFile(new URL("./fixtures/agent-cli.cjs", import.meta.url), "utf8")),
  { mode: 0o755 },
);
const samples = [];
try {
  for (let index = 0; index < count; index += 1) {
    const state = join(root, `state-${index}`);
    await mkdir(state);
    await copyFile(seed, join(state, "sessions.sqlite"));
    const file = join(output, `sample-${index + 1}.json`);
    const child = spawn(
      join(appRoot, "node_modules/.bin/electron"),
      [fileURLToPath(new URL("./desktop-benchmark.cjs", import.meta.url))],
      {
        cwd: appRoot,
        stdio: "inherit",
        env: {
          ...process.env,
          PATH: bin + delimiter + process.env.PATH,
          SHELL: "/bin/sh",
          KAIRO_FIXTURE_HISTORY: history,
          CODEX_HOME: join(root, "codex"),
          KAIRO_FIXTURE_NATIVE_HOME: join(root, "codex"),
          KAIRO_STATE_DIR: state,
          KAIRO_BENCH_SAMPLE: file,
        },
      },
    );
    const timer = setTimeout(() => child.kill("SIGTERM"), 60_000);
    try {
      const code = await new Promise((done, fail) => {
        child.once("exit", done);
        child.once("error", fail);
      });
      if (code !== 0) throw new Error(`Benchmark exited ${code}`);
    } finally {
      clearTimeout(timer);
    }
    const sample = JSON.parse(await readFile(file, "utf8"));
    for (const owned of new Map(
      [...sample.processes, ...sample.stages.flatMap((stage) => stage.processes)].map((row) => [
        row.pid,
        row,
      ]),
    ).values()) {
      try {
        process.kill(owned.pid, 0);
      } catch (error) {
        if (error.code === "ESRCH") continue;
        throw error;
      }
      throw new Error(`Benchmark process ${owned.pid} survived shutdown.`);
    }
    samples.push(sample);
  }
  const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  };
  const report = {
    revision:
      process.env.KAIRO_BENCH_REVISION ||
      execFileSync("git", ["rev-parse", "HEAD"], { cwd: appRoot, encoding: "utf8" }).trim(),
    machine: { platform: platform(), arch: arch(), cpu: cpus()[0].model, node: process.version },
    fixture: {
      workspaces: 24,
      files: 100,
      terminalSessions: 24,
      initiallyLiveTerminals: process.env.KAIRO_BENCH_EMPTY ? 0 : 1,
      samples: count,
      switchesPerSample: process.env.KAIRO_BENCH_EMPTY ? 0 : 10,
    },
    memoryMetric: "Summed process RSS in KiB; shared pages can be counted repeatedly",
    processAttribution:
      "Electron process family, excluding terminal shell PIDs and their descendants for host RSS",
    median: {
      stages: Object.fromEntries(
        [...new Set(samples.flatMap((sample) => sample.stages.map((stage) => stage.stage)))].map(
          (name) => {
            const stages = samples.flatMap((sample) =>
              sample.stages.filter((stage) => stage.stage === name),
            );
            return [
              name,
              {
                hostRssKB: median(stages.map((stage) => stage.hostRssKB)),
                totalRssKB: median(stages.map((stage) => stage.totalRssKB)),
              },
            ];
          },
        ),
      ),
      switchP95Ms:
        samples.flatMap((sample) => sample.switchMs).sort((a, b) => a - b)[
          Math.ceil(samples.flatMap((sample) => sample.switchMs).length * 0.95) - 1
        ] ?? null,
      startupMs: median(samples.map((sample) => sample.startupMs)),
      switchMs: median(samples.flatMap((sample) => sample.switchMs)),
      rssKB: median(samples.map((sample) => sample.rssKB)),
    },
    samples,
  };
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
  console.log(`Benchmark report: ${output}`, JSON.stringify(report.median));
} finally {
  await rm(root, { recursive: true, force: true });
}

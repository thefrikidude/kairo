#!/usr/bin/env node
// End-to-end check of the backend daemon in the real app: reconnect after the daemon dies, the
// daemon outliving a quit while work runs, the app reattaching on reopen, a daemon that stops
// when idle, and a daemon from another build being replaced only when idle.
// Needs `pnpm build && pnpm desktop:build`. Uses an isolated run and fixture agents only.
import { execFileSync } from "node:child_process";
import { utimesSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const control = join(repo, "scripts/verify/control.mjs");
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const c = (...args) =>
  execFileSync(process.execPath, [control, ...args], { cwd: repo, encoding: "utf8" }).trim();
const json = (...args) => JSON.parse(c(...args));
const evalJs = (code) => JSON.parse(c("eval", code));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(what, check, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const value = await check();
      if (value) return value;
    } catch {
      // The app may be mid-restart; keep looking until the deadline.
    }
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.`);
    await sleep(200);
  }
}

const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const daemonPid = () => json("daemon").pid;
const terminals = () =>
  evalJs(
    "window.kairo.listTerminals().then((t) => t.map(({pid, state, activity}) => ({pid, state, activity})))",
  );
const banner = () => evalJs('document.body.innerText.includes("This terminal was closed")');
const stopAll = () =>
  evalJs(
    "window.kairo.listTerminals().then((t) => Promise.all(t.map((x) => window.kairo.closeTerminal(x.id)))).then(() => true)",
  );

c("launch", "--daemon");
try {
  const first = await until("a daemon", daemonPid);
  const running = await until("a running terminal", async () => {
    const list = await terminals();
    return list.find((t) => t.state === "running");
  });
  check("the app started a daemon and its agent runs in it", alive(first) && !!running);

  // 1. The daemon dies under the app.
  process.kill(first, "SIGKILL");
  const second = await until("a new daemon", async () => {
    const pid = await daemonPid();
    return pid && pid !== first ? pid : 0;
  });
  const resumed = await until("the agent to run again", async () => {
    const list = await terminals();
    return list.find((t) => t.state === "running" && t.pid !== running.pid);
  });
  check("the app reconnects to a new daemon and the agent resumes", !!second && !!resumed);
  await sleep(1000);
  check("no closed-terminal banner after the daemon died", !(await banner()));
  check("no renderer errors after the daemon died", json("errors").length === 0, c("errors"));

  // 2. Quit with work running: the daemon and the agent stay.
  c("quit");
  await sleep(2500);
  check("the daemon outlives a quit while an agent runs", (await daemonPid()) === second);

  // 3. Reopen: the app attaches to the same daemon and the same terminal.
  c("relaunch");
  const again = await until("the reopened app to list terminals", async () => {
    const list = await terminals();
    return list.find((t) => t.state === "running");
  });
  check("reopening reattaches to the same daemon", (await daemonPid()) === second);
  check("reopening finds the same running terminal", again.pid === resumed.pid, `pid ${again.pid}`);

  // 4. A daemon from another build is not replaced while busy...
  const built = join(repo, "out/main/daemon.js");
  const bump = () => {
    const when = new Date(Date.now() + 60_000 * (results.length + 1));
    utimesSync(built, when, when);
  };
  c("quit");
  await sleep(2500);
  bump();
  c("relaunch");
  await until("the app", () => terminals());
  check("a daemon from another build is kept while it is busy", (await daemonPid()) === second);

  // 5. ...and is replaced when idle. The app is killed, not quit, so the idle daemon is left behind.
  await stopAll();
  await until(
    "an idle daemon",
    async () => !(await terminals()).some((t) => t.state === "running"),
  );
  const hostPid = json("status").pid;
  process.kill(hostPid, "SIGKILL");
  await until("the app to be gone", () => !alive(hostPid));
  check("an idle daemon is left running when the app dies", alive(second));
  bump();
  c("relaunch");
  const third = await until("a replacement daemon", async () => {
    const pid = await daemonPid();
    return pid && pid !== second ? pid : 0;
  });
  check("an idle daemon from another build is replaced", !!third && !alive(second));

  // 6. Quitting with nothing running stops the daemon.
  await stopAll();
  await until(
    "an idle daemon",
    async () => !(await terminals()).some((t) => t.state === "running"),
  );
  c("quit");
  await until("the idle daemon to stop on quit", async () => !(await daemonPid()), 15_000);
  check("an idle daemon stops when the app quits", !(await daemonPid()));
} catch (error) {
  check("the run completed", false, error.message);
} finally {
  // The build's age was moved to look like another build; put it back to now.
  utimesSync(join(repo, "out/main/daemon.js"), new Date(), new Date());
  c("cleanup");
}
const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);

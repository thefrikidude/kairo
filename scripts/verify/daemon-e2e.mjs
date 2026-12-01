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
  execFileSync(process.execPath, [control, ...args], {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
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

// Real macOS menu clicks on this run's own app process (found by pid, so nothing else is touched).
const script = (code) => execFileSync("osascript", ["-e", code], { encoding: "utf8" });
const trayQuitStop = (pid) => {
  const inProcess = `tell application "System Events" to tell (first process whose unix id is ${pid})`;
  script(`${inProcess} to click menu bar item 1 of menu bar 2`);
  script(
    `${inProcess} to click menu item "Quit and stop agents" of menu 1 of menu bar item 1 of menu bar 2`,
  );
};
const appQuit = (pid) =>
  script(
    `tell application "System Events" to tell (first process whose unix id is ${pid}) to click menu item "Quit Kairo" of menu 1 of menu bar item 2 of menu bar 1`,
  );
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
const openShell = () =>
  evalJs(
    "window.kairo.bootstrap().then((s) => window.kairo.createTerminal(s.activeWorkspaceId ?? s.workspaces[0].id))",
  );
const stopAll = () =>
  evalJs(
    "window.kairo.listTerminals().then((t) => Promise.all(t.map((x) => window.kairo.closeTerminal(x.id)))).then(() => true)",
  );

c("launch", "--daemon");
const root = json("status").root;
try {
  const first = await until("a daemon", daemonPid);
  await openShell();
  const running = await until("a running terminal", async () => {
    const list = await terminals();
    return list.find((t) => t.state === "running");
  });
  check("the app started a daemon and its terminal runs in it", alive(first) && !!running);

  // 1. The daemon dies under the app.
  process.kill(first, "SIGKILL");
  const second = await until("a new daemon", async () => {
    const pid = await daemonPid();
    return pid && pid !== first ? pid : 0;
  });
  const reopened = await until("the app to reconnect and open a terminal", async () => {
    await openShell();
    const list = await terminals();
    return list.find((t) => t.state === "running" && t.pid !== running.pid);
  });
  check("the app reconnects to a new daemon and can open a terminal", !!second && !!reopened);
  await sleep(1000);
  check("no closed-terminal banner after the daemon died", !(await banner()));
  check("no renderer errors after the daemon died", json("errors").length === 0, c("errors"));

  // 2. Quit with work running: the daemon and the terminal stay.
  c("quit");
  await sleep(2500);
  check("the daemon outlives a quit while a terminal runs", (await daemonPid()) === second);

  // 3. Reopen: the app attaches to the same daemon and the same terminal.
  c("relaunch");
  const again = await until("the reopened app to list terminals", async () => {
    const list = await terminals();
    return list.find((t) => t.state === "running");
  });
  check("reopening reattaches to the same daemon", (await daemonPid()) === second);
  check(
    "reopening finds the same running terminal",
    again.pid === reopened.pid,
    `pid ${again.pid}`,
  );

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

  // 7. The app's own Quit menu item (what Cmd+Q runs) keeps a busy daemon; a daemon that stopped
  // answering must not keep the app from quitting, and "Quit and stop agents" ends it anyway.
  c("relaunch");
  await until("the window", () => terminals());
  await openShell();
  const busy = await until("a running terminal", async () =>
    (await terminals()).some((t) => t.state === "running") ? daemonPid() : 0,
  );
  const host = json("status").pid;
  appQuit(host);
  await until("the app to quit", () => !alive(host), 20_000);
  check("Quit Kairo from the menu keeps a busy daemon", alive(busy));
  c("relaunch");
  await until("the app", () => terminals());
  const frozen = await daemonPid();
  process.kill(frozen, "SIGSTOP");
  const host2 = json("status").pid;
  trayQuitStop(host2);
  await until("the app to quit past a frozen daemon", () => !alive(host2), 25_000);
  check("Quit and stop agents ends a frozen daemon and the app", !alive(frozen) && !alive(host2));
} catch (error) {
  check("the run completed", false, error.message);
} finally {
  // The build's age was moved to look like another build; put it back to now.
  utimesSync(join(repo, "out/main/daemon.js"), new Date(), new Date());
  c("cleanup");
  // Cleanup must leave nothing of this run behind, fixture agents a daemon started included.
  let left = 0;
  try {
    left = execFileSync("pgrep", ["-f", root], { encoding: "utf8" }).trim().split("\n").length;
  } catch {
    // pgrep exits non-zero when nothing matches.
  }
  check("cleanup leaves no process of the run behind", left === 0, `${left} left`);
}
const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);

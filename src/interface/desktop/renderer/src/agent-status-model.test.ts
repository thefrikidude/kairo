import assert from "node:assert/strict";
import test from "node:test";
import type { AgentStatus } from "../../shared/api.js";
import {
  ago,
  countByState,
  defaultTab,
  itemsFor,
  matchesQuery,
  summarise,
  terminalStatuses,
  throttledRefresh,
  workingFor,
} from "./agent-status-model.js";

const item = (id: string, state: AgentStatus["state"], since: number): AgentStatus => ({
  id,
  source: "chat",
  title: id,
  state,
  since,
});

test("counts, tabs and the pill follow the most urgent state", () => {
  const all = [
    item("a", "idle", 1),
    item("b", "working", 2),
    item("c", "working", 3),
    item("d", "failed", 4),
  ];
  const counts = countByState(all);
  assert.deepEqual(counts, { needs_you: 0, failed: 1, working: 2, stalled: 0, idle: 1 });
  assert.equal(defaultTab(counts), "failed");
  assert.deepEqual(summarise(counts), { tone: "failed", label: "1 failed" });
  assert.deepEqual(summarise(countByState([item("a", "needs_you", 1), ...all])), {
    tone: "needs_you",
    label: "1 need you",
  });
  assert.deepEqual(summarise(countByState([])), { tone: "none", label: "No agents" });
  assert.equal(defaultTab(countByState([])), "idle");
});

test("agents that waited longest come first, except idle ones which show the latest first", () => {
  const all = [
    item("new", "needs_you", 30),
    item("old", "needs_you", 10),
    item("mid", "needs_you", 20),
    item("i1", "idle", 5),
    item("i2", "idle", 50),
  ];
  assert.deepEqual(
    itemsFor(all, "needs_you").map((entry) => entry.id),
    ["old", "mid", "new"],
  );
  assert.deepEqual(
    itemsFor(all, "idle").map((entry) => entry.id),
    ["i2", "i1"],
  );
});

test("ages are short", () => {
  const now = 10_000_000;
  assert.equal(ago(now - 10_000, now), "now");
  assert.equal(ago(now - 4 * 60_000, now), "4m");
  assert.equal(ago(now - 3 * 3_600_000, now), "3h");
  assert.equal(ago(now - 2 * 86_400_000, now), "2d");
});

test("terminal agents are listed once per workspace and marked as guessed", () => {
  const workspace = (id: string) => ({
    id,
    repositoryPath: `/code/${id}`,
    directory: `/code/${id}`,
    kind: "folder" as const,
    managed: false,
    createdAt: 1,
    name: id,
  });
  const terminal = (
    workspaceId: string,
    activity: "working" | "waiting" | "idle",
    state = "running",
  ) =>
    ({
      id: `${workspaceId}-${activity}`,
      workspaceId,
      directory: "/",
      title: "t",
      pid: 1,
      state,
      activity,
      columns: 80,
      rows: 24,
    }) as never;
  const items = terminalStatuses(
    [workspace("a"), workspace("b"), workspace("c"), workspace("d")],
    [
      terminal("a", "working"),
      terminal("a", "waiting"),
      terminal("b", "working"),
      terminal("c", "idle", "exited"),
    ],
    () => 7,
  );
  assert.deepEqual(
    items.map((entry) => [entry.id, entry.state, entry.inferred]),
    [
      ["a", "needs_you", true],
      ["b", "working", true],
    ],
  );
});

test("search matches every word, in any order, across name, project, agent and detail", () => {
  const entry: AgentStatus = {
    id: "a",
    source: "chat",
    title: "Billing webhooks",
    project: "payments",
    state: "needs_you",
    detail: "Edit src/auth/refresh.ts",
    since: 1,
  };
  assert.equal(matchesQuery(entry, ""), true);
  assert.equal(matchesQuery(entry, "  "), true);
  assert.equal(matchesQuery(entry, "BILLING"), true);
  assert.equal(matchesQuery(entry, "webhooks billing"), true);
  assert.equal(matchesQuery(entry, "payments refresh"), true);
  assert.equal(matchesQuery(entry, "claude", "Claude"), true);
  assert.equal(matchesQuery(entry, "billing deploy"), false);
  assert.equal(matchesQuery({ ...entry, question: { text: "Use Stripe v3?" } }, "stripe"), true);
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a refresh runs at once, a burst is folded into one more, and the last change is not missed", async () => {
  let runs = 0;
  const look = throttledRefresh(() => runs++, 40);
  look.refresh();
  assert.equal(runs, 1, "the first ask runs immediately");
  for (let i = 0; i < 20; i++) look.refresh();
  assert.equal(runs, 1, "asks during the wait do not run");
  await pause(80);
  assert.equal(runs, 2, "one more run follows the burst");
  await pause(80);
  assert.equal(runs, 2, "and nothing runs without a new ask");
  look.stop();
});

test("a refresher that was stopped and used again still runs, as after a development remount", async () => {
  let runs = 0;
  const look = throttledRefresh(() => runs++, 40);
  look.refresh();
  // React's development double-mount cleans up while a wait is pending, then mounts again.
  look.stop();
  look.refresh();
  assert.equal(runs, 2, "the second mount's first ask runs at once instead of being swallowed");
  look.refresh();
  await pause(80);
  assert.equal(runs, 3, "and later asks still get through");
  look.stop();
});

test("working time counts seconds, then minutes, then hours", () => {
  const now = 10_000_000;
  assert.equal(workingFor(now - 12_400, now), "Working 12s");
  assert.equal(workingFor(now - 4 * 60_000 - 30_000, now), "Working 4m");
  assert.equal(workingFor(now - 2 * 3_600_000, now), "Working 2h");
  assert.equal(workingFor(now + 5_000, now), "Working 0s");
});

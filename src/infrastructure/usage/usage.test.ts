import assert from "node:assert/strict";
import test from "node:test";
import type { AgentUsage } from "../../domain/usage.js";
import { parseClaudeUsage } from "./claude-usage.js";
import { codexUsage } from "./codex-usage.js";
import { UsageService } from "./usage-service.js";

test("Codex's rate limits become a monthly window on the free plan", () => {
  // What `account/rateLimits/read` returned on a free plan.
  const limits = {
    limitId: "codex",
    primary: { usedPercent: 15, windowDurationMins: 43200, resetsAt: 1796969839 },
    secondary: null,
    planType: "free",
  };
  assert.deepEqual(codexUsage({ rateLimits: limits, rateLimitsByLimitId: { codex: limits } }), {
    plan: "free",
    windows: [{ id: "primary", label: "Monthly", usedPercent: 15, resetsAt: 1796969839000 }],
  });
});

test("paid Codex plans have a 5-hour and a weekly window", () => {
  const usage = codexUsage({
    rateLimits: {
      planType: "plus",
      primary: { usedPercent: 120, windowDurationMins: 300, resetsAt: 10 },
      secondary: { usedPercent: 40, windowDurationMins: 10080 },
    },
  });
  assert.deepEqual(
    usage.windows.map((window) => [window.label, window.usedPercent]),
    [
      ["5-hour", 100],
      ["Weekly", 40],
    ],
  );
});

test("Claude's /usage reply is read for its plan and limits", () => {
  const markdown = [
    "## Usage",
    "",
    "> Claude Max subscription usage",
    "",
    "### Limits",
    "",
    "**5-hour limit** — **37%** · Resets Nov 17, 3:00 PM PST",
    "",
    "`███░░░░░░░`",
    "",
    "**Weekly · all models** — **12.5%** · Resets Nov 21, 9:00 AM PST",
    "",
    "**Weekly · Opus** — **80%**",
    "",
    "### This session",
    "| Cost | API time | Active |",
  ].join("\n");
  assert.deepEqual(parseClaudeUsage(markdown), {
    plan: "Max",
    windows: [
      {
        id: "5-hour-limit",
        label: "5-hour",
        usedPercent: 37,
        resetText: "Resets Nov 17, 3:00 PM PST",
      },
      {
        id: "weekly-all-models",
        label: "Weekly all models",
        usedPercent: 12.5,
        resetText: "Resets Nov 21, 9:00 AM PST",
      },
      { id: "weekly-opus", label: "Weekly Opus", usedPercent: 80, resetText: undefined },
    ],
  });
  assert.deepEqual(parseClaudeUsage("no limits here").windows, []);
});

const usage = (agentId: string, percent: number): AgentUsage => ({
  agentId,
  windows: [{ id: "w", label: "Weekly", usedPercent: percent }],
  updatedAt: 1,
});

test("usage is read once at a time, not again too soon, and keeps old numbers on failure", async () => {
  let reads = 0;
  let fail = false;
  let changes = 0;
  const service = new UsageService(
    {
      codex: async () => {
        reads++;
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (fail) throw new Error("offline");
        return usage("codex", reads * 10);
      },
    },
    () => changes++,
    60_000,
  );
  assert.equal(service.supports("codex"), true);
  assert.equal(service.supports("opencode"), false);
  await Promise.all([service.refresh("codex"), service.refresh("codex")]);
  assert.equal(reads, 1, "two askers share one read");
  await service.refresh("codex");
  assert.equal(reads, 1, "asking again right away does not read again");
  fail = true;
  await service.refresh("codex", true);
  assert.equal(reads, 2, "forcing reads again");
  const [kept] = service.all();
  assert.equal(kept?.windows[0]?.usedPercent, 10, "the last good numbers stay");
  assert.equal(kept?.error, "offline");
  assert.equal(changes, 2);
  await service.refresh("unknown");
});

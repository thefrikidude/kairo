import assert from "node:assert/strict";
import test from "node:test";
import { busiest, formatPercent, resetLabel, usageLevel } from "./usage-model.js";

const window = (usedPercent: number, extra = {}) => ({
  id: "w",
  label: "Weekly",
  usedPercent,
  ...extra,
});

test("usage levels turn amber at 80% and red at 95%", () => {
  assert.deepEqual([0, 79, 80, 94.9, 95, 100].map(usageLevel), [
    "ok",
    "ok",
    "high",
    "high",
    "full",
    "full",
  ]);
});

test("the busiest window is the one closest to its limit", () => {
  assert.equal(busiest(undefined), undefined);
  assert.equal(busiest({ agentId: "a", windows: [], updatedAt: 0 }), undefined);
  const usage = { agentId: "a", updatedAt: 0, windows: [window(10), window(70), window(40)] };
  assert.equal(busiest(usage)?.usedPercent, 70);
});

test("percentages and reset times read plainly", () => {
  assert.equal(formatPercent(15), "15%");
  assert.equal(formatPercent(12.5), "12.5%");
  const now = 1_000_000_000_000;
  const at = (minutes: number) => window(1, { resetsAt: now + minutes * 60_000 });
  assert.equal(resetLabel(at(0), now), "resets now");
  assert.equal(resetLabel(at(45), now), "resets in 45m");
  assert.equal(resetLabel(at(130), now), "resets in 2h 10m");
  assert.equal(resetLabel(at(24 * 60 * 3 + 4 * 60), now), "resets in 3d 4h");
  assert.equal(resetLabel(window(1, { resetText: "Resets Nov 17" }), now), "Resets Nov 17");
  assert.equal(resetLabel(window(1), now), undefined);
});

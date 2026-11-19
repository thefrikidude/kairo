import assert from "node:assert/strict";
import test from "node:test";
import { RespawnThrottle } from "./respawn-throttle.js";

test("starts beyond the limit wait until old ones age out of the window", () => {
  let now = 0;
  const throttle = new RespawnThrottle(3, 1000, () => now);
  for (const at of [0, 100, 200]) {
    now = at;
    assert.deepEqual(throttle.admit(), { allowed: true });
  }
  now = 300;
  assert.deepEqual(throttle.admit(), { allowed: false, retryAfterMs: 700 });
  now = 1001;
  assert.deepEqual(throttle.admit(), { allowed: true });
});

import assert from "node:assert/strict";
import test from "node:test";
import type { AgentStatus } from "../../../domain/chat.js";
import { announce, attention, badgeText, notice, subscriptText, tooltip } from "./attention.js";

const item = (id: string, state: AgentStatus["state"], since = 1, extra = {}): AgentStatus => ({
  id,
  source: "chat",
  title: `chat ${id}`,
  state,
  since,
  ...extra,
});

test("only chats that need the user or failed count, longest waiting first", () => {
  const summary = attention([
    item("a", "working"),
    item("b", "needs_you", 9),
    item("c", "failed", 3),
    item("d", "idle"),
  ]);
  assert.deepEqual(
    summary.items.map((entry) => entry.id),
    ["c", "b"],
  );
  assert.equal(badgeText(summary), "2");
  assert.equal(tooltip(summary), "Kairo: 1 need you, 1 failed");
  assert.equal(badgeText(attention([item("a", "idle")])), "");
  assert.equal(subscriptText(summary), "₂");
  assert.equal(subscriptText(attention([])), "");
  const many = attention(
    Array.from({ length: 12 }, (_, index) => item(String(index), "needs_you")),
  );
  assert.equal(subscriptText(many), "₉₊");
  assert.equal(tooltip(attention([])), "Kairo is running");
});

test("a chat is announced once per occasion, and the first look announces nothing", () => {
  const first = announce(undefined, attention([item("a", "needs_you", 1)]));
  assert.deepEqual(first.fresh, []);
  const same = announce(first.seen, attention([item("a", "needs_you", 1)]));
  assert.deepEqual(same.fresh, []);
  const another = announce(
    same.seen,
    attention([item("a", "needs_you", 1), item("b", "failed", 5)]),
  );
  assert.deepEqual(
    another.fresh.map((entry) => entry.id),
    ["b"],
  );
  // It was answered, then asked again later: that is a new occasion.
  const answered = announce(another.seen, attention([]));
  const again = announce(answered.seen, attention([item("a", "needs_you", 7)]));
  assert.deepEqual(
    again.fresh.map((entry) => entry.id),
    ["a"],
  );
});

test("a notification names the agent and says why", () => {
  const name = (id?: string) => (id === "codex" ? "Codex" : "Agent");
  assert.deepEqual(
    notice(
      item("a", "needs_you", 1, { agentId: "codex", question: { text: "Which file?" } }),
      name,
    ),
    { title: "Codex needs you", body: "chat a: Which file?" },
  );
  assert.equal(
    notice(item("a", "failed", 1, { detail: "boom" }), name).title,
    "Agent stopped with an error",
  );
});

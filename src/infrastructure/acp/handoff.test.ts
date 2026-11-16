import assert from "node:assert/strict";
import test from "node:test";
import type { ChatEvent } from "../../domain/chat.js";
import { buildHandoff } from "./handoff.js";

let seq = 0;
const event = (kind: ChatEvent["kind"], text: string, agentId?: string, extra = {}): ChatEvent => ({
  id: String(++seq),
  seq: seq,
  kind,
  text,
  agentId,
  createdAt: 0,
  ...extra,
});
const name = (id?: string) => (id === "codex" ? "Codex" : id === "claude" ? "Claude" : "Agent");

test("an agent with no conversation of its own gets everything before the new message", () => {
  seq = 0;
  const events = [
    event("user", "hello", "claude"),
    event("agent", "hi", "claude"),
    event("switch", "Switched to Codex", "codex"),
    event("user", "continue", "codex"),
  ];
  const result = buildHandoff({ events, target: "codex", resumed: false, mark: 0, name });
  assert.equal(result?.strategy, "full");
  assert.equal(result?.items, 2);
  assert.match(result!.text, /User: hello\nClaude: hi\n/);
  assert.doesNotMatch(result!.text, /continue/);
  assert.equal(result?.upToSeq, 3);
});

test("a resumed agent only gets what others did since it last took part", () => {
  seq = 0;
  const events = [
    event("user", "one", "codex"),
    event("agent", "reply one", "codex"),
    event("user", "two", "claude"),
    event("agent", "reply two", "claude"),
    event("user", "three", "codex"),
  ];
  const result = buildHandoff({ events, target: "codex", resumed: true, mark: 0, name });
  assert.equal(result?.strategy, "delta");
  assert.match(result!.text, /User: two\nClaude: reply two/);
  assert.doesNotMatch(result!.text, /reply one/);
  // Told once, not again: the mark moves past it.
  assert.equal(
    buildHandoff({ events, target: "codex", resumed: true, mark: result!.upToSeq, name }),
    undefined,
  );
});

test("nothing is sent when the agent missed nothing", () => {
  seq = 0;
  const events = [
    event("user", "one", "codex"),
    event("agent", "r", "codex"),
    event("user", "two", "codex"),
  ];
  assert.equal(buildHandoff({ events, target: "codex", resumed: true, mark: 0, name }), undefined);
  assert.equal(
    buildHandoff({
      events: [event("user", "first", "codex")],
      target: "codex",
      resumed: false,
      mark: 0,
      name,
    }),
    undefined,
  );
});

test("tool calls become one line, sub-agent calls and notices are left out", () => {
  seq = 0;
  const tool = (extra: object) => ({
    id: "t",
    status: "completed" as const,
    startedAt: 0,
    ...extra,
  });
  const events = [
    event("user", "build", "claude"),
    event("tool_call", "Run", "claude", {
      tool: tool({
        name: "Bash",
        command: "pnpm  build",
        exitCode: 1,
        status: "failed",
        output: "boom\nbad",
      }),
    }),
    event("tool_call", "inner", "claude", { tool: tool({ parentId: "x", name: "Read" }) }),
    event("notice", "something", "claude"),
    event("user", "next", "codex"),
  ];
  const result = buildHandoff({ events, target: "codex", resumed: false, mark: 0, name });
  assert.equal(result?.items, 2);
  assert.match(result!.text, /Claude used Bash: pnpm build \(failed, exit code 1\) → boom bad/);
  assert.doesNotMatch(result!.text, /inner|something/);
});

test("the size limit drops the oldest items and says so", () => {
  seq = 0;
  const events = [
    ...Array.from({ length: 10 }, (_, index) =>
      event("user", `message ${index} ${"x".repeat(40)}`, "claude"),
    ),
    event("user", "now", "codex"),
  ];
  const result = buildHandoff({
    events,
    target: "codex",
    resumed: false,
    mark: 0,
    name,
    budget: 200,
  });
  assert.ok(result!.omitted > 0 && result!.items + result!.omitted === 10);
  assert.match(result!.text, /earlier items were left out/);
  assert.match(result!.text, /message 9/);
  assert.doesNotMatch(result!.text, /message 0/);
});

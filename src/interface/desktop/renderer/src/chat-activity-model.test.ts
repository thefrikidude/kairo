import assert from "node:assert/strict";
import test from "node:test";
import type { ChatToolCall } from "../../shared/api.js";
import {
  callLabel,
  elapsed,
  summarise,
  tokenizeCommand,
  toolName,
  toRows,
  type ActivityMessage,
  type ToolItem,
} from "./chat-activity-model.js";

const call = (id: string, fields: Partial<ChatToolCall> = {}): ChatToolCall => ({
  id,
  status: "completed",
  startedAt: 1000,
  ...fields,
});
const tool = (id: string, fields: Partial<ChatToolCall> = {}): ActivityMessage => ({
  id: `e-${id}`,
  role: "tool_call",
  text: "Terminal",
  tool: call(id, fields),
});
const say = (id: string, role: string): ActivityMessage => ({ id, role, text: id });
const item = (fields: Partial<ChatToolCall> = {}, text = "Terminal"): ToolItem => ({
  id: "i",
  text,
  tool: call("t", fields),
  children: [],
});

test("calls that follow one another form one group, and anything said between splits them", () => {
  const rows = toRows([
    say("hi", "user"),
    tool("a", { kind: "execute" }),
    tool("b", { kind: "read" }),
    say("done", "agent"),
    tool("c", { kind: "execute" }),
  ]);
  assert.deepEqual(
    rows.map((row) => (row.kind === "tools" ? row.items.map((i) => i.tool?.id) : row.kind)),
    ["message", ["a", "b"], "message", ["c"]],
  );
});

test("a sub-agent's calls nest inside its call, and background commands stand apart", () => {
  const rows = toRows([
    tool("agent", { name: "Agent", kind: "think" }),
    tool("inner1", { parentId: "agent", kind: "execute" }),
    tool("inner2", { parentId: "agent", kind: "execute" }),
    tool("bg", { background: true, kind: "execute" }),
    tool("after", { kind: "read" }),
  ]);
  assert.deepEqual(
    rows.map((row) => row.kind),
    ["tools", "background", "tools"],
  );
  const first = rows[0] as Extract<(typeof rows)[number], { kind: "tools" }>;
  assert.deepEqual(
    first.items.map((i) => [i.tool?.id, i.children.length]),
    [["agent", 2]],
  );
});

test("events saved before calls had records still make a group and read as their old text", () => {
  const rows = toRows([
    { id: "1", role: "tool_call", text: "ToolSearch" },
    { id: "2", role: "tool_call", text: "Terminal" },
  ]);
  assert.equal(rows.length, 1);
  const first = rows[0] as Extract<(typeof rows)[number], { kind: "tools" }>;
  assert.equal(callLabel(first.items[0]!), "ToolSearch");
  assert.deepEqual(summarise(first.items), {
    label: "Used 2 tools",
    running: false,
    failed: false,
  });
});

test("a call is named by its description, else its command, else a real title, never the placeholder", () => {
  assert.equal(
    callLabel(item({ description: "Print hello", command: "echo hello" })),
    "Print hello",
  );
  assert.equal(callLabel(item({ command: "sleep 5 && echo hi" })), "sleep 5 && echo hi");
  assert.equal(callLabel(item({ title: "Read src/a.ts" })), "Read src/a.ts");
  assert.equal(callLabel(item({ title: "Terminal" }, "Terminal")), "Terminal");
  assert.equal(callLabel(item({ command: `echo ${"x".repeat(300)}` })).length, 120);
});

test("a group reads as a count, in the present tense while any call is running", () => {
  const done = [item({ kind: "execute" }), item({ kind: "execute" }), item({ kind: "read" })];
  assert.deepEqual(summarise(done), {
    label: "Ran 2 commands, read 1 file",
    running: false,
    failed: false,
  });
  const live = [item({ kind: "execute", status: "running" }), item({ kind: "read" })];
  assert.deepEqual(summarise(live), {
    label: "Running 1 command, reading 1 file",
    running: true,
    failed: false,
  });
  assert.equal(summarise([item({ kind: "execute", status: "failed" }), ...done]).failed, true);
  assert.equal(
    summarise([item({ name: "Agent", kind: "think" }), item({ kind: "edit" })]).label,
    "Edited 1 file, ran 1 sub-agent",
  );
  assert.equal(summarise([item({ description: "Build the project" })]).label, "Build the project");
});

test("elapsed time reads in seconds, minutes and hours, and stops when the call finished", () => {
  assert.equal(elapsed(call("t", { startedAt: 0 }), 6000), "6s");
  assert.equal(elapsed(call("t", { startedAt: 0, finishedAt: 125_000 }), 999_999), "2m 5s");
  assert.equal(elapsed(call("t", { startedAt: 0 }), 3_780_000), "1h 3m");
});

test("a card is headed by the tool's name, with Bash for a shell command", () => {
  assert.equal(toolName(call("t", { name: "Read" })), "Read");
  assert.equal(toolName(call("t", { kind: "execute" })), "Bash");
  assert.equal(toolName(call("t", { name: "exec_command", kind: "execute" })), "Bash");
  assert.equal(toolName(undefined), "Tool");
});

test("a shell command splits into programs, flags, strings and operators", () => {
  const kinds = (command: string) =>
    tokenizeCommand(command)
      .filter((token) => token.type !== "plain" || token.text.trim())
      .map((token) => `${token.type}:${token.text}`);
  assert.deepEqual(kinds("sleep 5 && echo hi"), [
    "command:sleep",
    "plain:5",
    "operator:&&",
    "command:echo",
    "plain:hi",
  ]);
  assert.deepEqual(kinds('grep -rn "a b" src | wc -l'), [
    "command:grep",
    "flag:-rn",
    'string:"a b"',
    "plain:src",
    "operator:|",
    "command:wc",
    "flag:-l",
  ]);
  assert.equal(
    tokenizeCommand("cd /x; ls")
      .map((t) => t.text)
      .join(""),
    "cd /x; ls",
  );
});

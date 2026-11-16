import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AcpSession, type AcpPermissionRequest } from "./acp-session.js";

const fixture = {
  command: process.execPath,
  args: [fileURLToPath(new URL("./fixture-agent.js", import.meta.url))],
};

function record() {
  const log = {
    items: [] as [string, string][],
    deltas: [] as string[],
    asked: [] as AcpPermissionRequest[],
  };
  return {
    log,
    handlers: {
      delta: (text: string) => log.deltas.push(text),
      item: (kind: "agent" | "tool_call", text: string) => log.items.push([kind, text]),
      permission: (request: AcpPermissionRequest) => log.asked.push(request),
    },
  };
}

test("a prompt streams text and keeps one finished reply", async () => {
  const { log, handlers } = record();
  const session = await AcpSession.start(fixture, tmpdir(), handlers);
  try {
    assert.equal(await session.prompt("hello"), "end_turn");
    assert.deepEqual(log.deltas, ["You said: ", "hello"]);
    assert.deepEqual(log.items, [["agent", "You said: hello"]]);
  } finally {
    session.close();
  }
});

test("a permission request waits for an answer and the agent acts on it", async () => {
  const { log, handlers } = record();
  const session = await AcpSession.start(fixture, tmpdir(), handlers);
  try {
    const turn = session.prompt("ask to write");
    while (!log.asked.length) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(log.asked[0]?.title, "Write notes.txt");
    assert.deepEqual(
      log.asked[0]?.options.map((option) => option.id),
      ["allow", "deny"],
    );
    assert.equal(session.answer(log.asked[0]!.id, "allow"), true);
    await turn;
    assert.deepEqual(log.items, [
      ["tool_call", "Write notes.txt"],
      ["agent", "Done."],
    ]);
  } finally {
    session.close();
  }
});

test("cancelling a pending permission answers it as cancelled", async () => {
  const { log, handlers } = record();
  const session = await AcpSession.start(fixture, tmpdir(), handlers);
  try {
    const turn = session.prompt("ask again");
    while (!log.asked.length) await new Promise((resolve) => setTimeout(resolve, 10));
    await session.cancel();
    await turn;
    assert.equal(session.answer(log.asked[0]!.id, "allow"), false);
  } finally {
    session.close();
  }
});

test("an agent error rejects the prompt with its message", async () => {
  const { handlers } = record();
  const session = await AcpSession.start(fixture, tmpdir(), handlers);
  try {
    await assert.rejects(session.prompt("fail now"), /failed on purpose/);
  } finally {
    session.close();
  }
});

test("an agent that cannot start fails with a readable error", async () => {
  const { handlers } = record();
  await assert.rejects(
    AcpSession.start({ command: "kairo-no-such-agent", args: [] }, tmpdir(), handlers),
    /Could not start the agent/,
  );
});

test("the agent's model setting can be read and changed", async () => {
  const { handlers } = record();
  const session = await AcpSession.start(fixture, tmpdir(), handlers);
  try {
    const model = session.config.find((option) => option.category === "model");
    assert.equal(model?.current, "fast");
    assert.deepEqual(
      model?.values.map((value) => value.value),
      ["fast", "smart"],
    );
    const changed = await session.setConfig("model", "smart");
    assert.equal(changed.find((option) => option.id === "model")?.current, "smart");
    assert.equal(session.config.find((option) => option.id === "model")?.current, "smart");
  } finally {
    session.close();
  }
});

test("a conversation can be resumed by its session id", async () => {
  const { log, handlers } = record();
  const first = await AcpSession.start(fixture, tmpdir(), handlers);
  const id = first.sessionId;
  assert.equal(first.resumed, false);
  first.close();
  const second = await AcpSession.start(fixture, tmpdir(), handlers, id);
  try {
    assert.equal(second.resumed, true);
    assert.equal(second.sessionId, id);
    await second.prompt("resumed?");
    assert.deepEqual(log.items.at(-1), ["agent", "Resumed: yes"]);
  } finally {
    second.close();
  }
});

test("a conversation the agent no longer has starts a new one", async () => {
  const { log, handlers } = record();
  const session = await AcpSession.start(fixture, tmpdir(), handlers, "gone-1");
  try {
    assert.equal(session.resumed, false);
    assert.notEqual(session.sessionId, "gone-1");
    await session.prompt("resumed?");
    assert.deepEqual(log.items.at(-1), ["agent", "Resumed: no"]);
  } finally {
    session.close();
  }
});

test("a command's output streamed in pieces is put back together", async () => {
  const { handlers } = record();
  const outputs: (string | undefined)[] = [];
  const session = await AcpSession.start(fixture, tmpdir(), {
    ...handlers,
    tool: (call) => outputs.push(call.output),
  });
  try {
    await session.prompt("pieces");
    assert.deepEqual(outputs.filter(Boolean), ["hi\n", "hi\nthere\n"]);
  } finally {
    session.close();
  }
});

test("an edit's diff becomes text and a non-zero exit code fails the call", async () => {
  const { handlers } = record();
  const calls = new Map<string, { output?: string; status?: string }>();
  const session = await AcpSession.start(fixture, tmpdir(), {
    ...handlers,
    tool: (call) =>
      // Like the store: a field an update leaves out keeps its earlier value.
      calls.set(call.id, {
        ...calls.get(call.id),
        ...Object.fromEntries(Object.entries(call).filter(([, value]) => value !== undefined)),
      }),
  });
  try {
    await session.prompt("codex edit");
    assert.equal(calls.get("t-edit")?.output, "/p/d.txt\n- a\n+ b\n+ c");
    assert.equal(calls.get("t-fail")?.status, "failed");
  } finally {
    session.close();
  }
});

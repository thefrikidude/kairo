import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AcpChats } from "./acp-chats.js";

const fixture = {
  command: process.execPath,
  args: [fileURLToPath(new URL("./fixture-agent.js", import.meta.url))],
};

function harness(memory: { sessionId?: string; config: Record<string, string> } = { config: {} }) {
  const saved: { kind: string; text: string }[] = [];
  const changes: string[] = [];
  const chats = new AcpChats({
    loadState: () => ({ agentId: "fixture", ...memory }),
    saveSession: (_id, _agent, sessionId) => (memory.sessionId = sessionId),
    saveConfig: (_id, config) => (memory.config = { ...config }),
    append: (_id, events, agentId) => {
      saved.push(...events.map((event) => ({ kind: event.kind, text: event.text })));
      return { agentId, events: [] };
    },
    changed: (id) => changes.push(id),
    command: (agentId) => (agentId === "fixture" ? fixture : undefined),
  });
  const settled = async () => {
    for (let wait = 0; wait < 200 && chats.live("c1"); wait++)
      await new Promise((resolve) => setTimeout(resolve, 10));
  };
  return { chats, saved, changes, settled };
}

test("a sent message is saved, answered by the agent and saved again", async () => {
  const { chats, saved, changes, settled } = harness();
  try {
    await chats.send("c1", tmpdir(), "fixture", "hi there");
    assert.equal(chats.live("c1")?.busy, true);
    await settled();
    assert.deepEqual(saved, [
      { kind: "user", text: "hi there" },
      { kind: "agent", text: "You said: hi there" },
    ]);
    assert.equal(chats.live("c1"), undefined);
    assert.ok(changes.length > 0);
  } finally {
    chats.close();
  }
});

test("a chat reports that the agent is starting until it is ready", async () => {
  const { chats, settled } = harness();
  try {
    await chats.send("c1", tmpdir(), "fixture", "ask first");
    assert.equal(chats.live("c1")?.starting, true);
    while (!chats.live("c1")?.permission) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(chats.live("c1")?.starting, false);
    await chats.cancel("c1");
    await settled();
  } finally {
    chats.close();
  }
});

test("a permission request shows as live state and its answer is recorded", async () => {
  const { chats, saved, settled } = harness();
  try {
    await chats.send("c1", tmpdir(), "fixture", "ask please");
    while (!chats.live("c1")?.permission) await new Promise((resolve) => setTimeout(resolve, 10));
    const request = chats.live("c1")!.permission!;
    chats.answer("c1", request.id, "allow");
    await settled();
    assert.deepEqual(
      saved.map((event) => event.kind),
      ["user", "tool_call", "permission", "agent"],
    );
    assert.equal(saved[2]?.text, "Allow: Write notes.txt");
    assert.equal(saved[3]?.text, "Done.");
  } finally {
    chats.close();
  }
});

test("a second message while the agent is replying is refused", async () => {
  const { chats, settled } = harness();
  try {
    await chats.send("c1", tmpdir(), "fixture", "ask first");
    await assert.rejects(chats.send("c1", tmpdir(), "fixture", "again"), /still replying/);
    while (!chats.live("c1")?.permission) await new Promise((resolve) => setTimeout(resolve, 10));
    await chats.cancel("c1");
    await settled();
  } finally {
    chats.close();
  }
});

test("an agent failure becomes a notice and the next message starts fresh", async () => {
  const { chats, saved, settled } = harness();
  try {
    await chats.send("c1", tmpdir(), "fixture", "fail now");
    await settled();
    assert.equal(saved.at(-1)?.kind, "notice");
    assert.match(saved.at(-1)!.text, /failed on purpose/);
    await chats.send("c1", tmpdir(), "fixture", "back");
    await settled();
    assert.equal(saved.at(-1)?.text, "You said: back");
  } finally {
    chats.close();
  }
});

test("stopping before the agent is ready sends nothing", async () => {
  const { chats, saved, settled } = harness();
  try {
    await chats.send("c1", tmpdir(), "fixture", "never sent");
    await chats.cancel("c1");
    await settled();
    assert.deepEqual(saved, [{ kind: "user", text: "never sent" }]);
  } finally {
    chats.close();
  }
});

test("preparing starts the agent so its model can be changed and is used by the next message", async () => {
  const { chats, saved, settled } = harness();
  try {
    assert.equal(chats.config("c1"), undefined);
    chats.prepare("c1", tmpdir(), "fixture");
    while (!chats.config("c1")) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(chats.config("c1")?.[0]?.current, "fast");
    await chats.setConfig("c1", "model", "smart");
    assert.equal(chats.config("c1")?.[0]?.current, "smart");
    await chats.send("c1", tmpdir(), "fixture", "which model");
    await settled();
    assert.equal(saved.at(-1)?.text, "Model: smart");
  } finally {
    chats.close();
  }
});

test("the permission mode is a setting like the model, kept across a restart", async () => {
  const memory: { sessionId?: string; config: Record<string, string> } = { config: {} };
  const before = harness(memory);
  try {
    before.chats.prepare("c1", tmpdir(), "fixture");
    while (!before.chats.config("c1")) await new Promise((resolve) => setTimeout(resolve, 10));
    const mode = before.chats.config("c1")?.find((option) => option.category === "mode");
    assert.deepEqual(
      mode?.values.map((value) => value.value),
      ["default", "plan"],
    );
    await before.chats.setConfig("c1", "mode", "plan");
  } finally {
    before.chats.close();
  }
  const after = harness(memory);
  try {
    after.chats.prepare("c1", tmpdir(), "fixture");
    while (!after.chats.config("c1")) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(after.chats.config("c1")?.find((option) => option.id === "mode")?.current, "plan");
  } finally {
    after.chats.close();
  }
});

test("the agent's slash commands are available once it has started", async () => {
  const { chats } = harness();
  try {
    chats.prepare("c1", tmpdir(), "fixture");
    while (!chats.commands("c1")) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(
      chats.commands("c1")?.map((command) => command.name),
      ["compact", "review"],
    );
    assert.equal(chats.commands("c1")?.[1]?.hint, "branch or PR");
  } finally {
    chats.close();
  }
});

test("commands from last time show at once and are refreshed and saved once the agent starts", async () => {
  const cache = new Map<string, { name: string; description: string }[]>();
  cache.set("fixture", [{ name: "old", description: "From an earlier run" }]);
  const chats = new AcpChats({
    append: (_id, _events, agentId) => ({ agentId, events: [] }),
    changed: () => {},
    command: (agentId) => (agentId === "fixture" ? fixture : undefined),
    cachedCommands: (_id, agentId) => cache.get(agentId),
    saveCommands: (_id, agentId, _dir, commands) => cache.set(agentId, commands),
  });
  try {
    chats.prepare("c1", tmpdir(), "fixture");
    // Before the agent process has answered, the saved list is already there.
    assert.deepEqual(
      chats.commands("c1")?.map((command) => command.name),
      ["old"],
    );
    while (chats.commands("c1")?.[0]?.name === "old")
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(
      chats.commands("c1")?.map((command) => command.name),
      ["compact", "review"],
    );
    assert.deepEqual(
      cache.get("fixture")?.map((command) => command.name),
      ["compact", "review"],
    );
  } finally {
    chats.close();
  }
});

test("a chosen model is applied again when the agent restarts", async () => {
  const { chats, saved, settled } = harness();
  try {
    chats.prepare("c1", tmpdir(), "fixture");
    while (!chats.config("c1")) await new Promise((resolve) => setTimeout(resolve, 10));
    await chats.setConfig("c1", "model", "smart");
    await chats.send("c1", tmpdir(), "fixture", "fail now");
    await settled();
    assert.equal(saved.at(-1)?.kind, "notice");
    await chats.send("c1", tmpdir(), "fixture", "which model");
    await settled();
    assert.equal(saved.at(-1)?.text, "Model: smart");
  } finally {
    chats.close();
  }
});

test("after a restart the chat resumes its session and keeps the chosen model", async () => {
  const memory: { sessionId?: string; config: Record<string, string> } = { config: {} };
  const before = harness(memory);
  try {
    before.chats.prepare("c1", tmpdir(), "fixture");
    while (!before.chats.config("c1")) await new Promise((resolve) => setTimeout(resolve, 10));
    await before.chats.setConfig("c1", "model", "smart");
  } finally {
    before.chats.close();
  }
  assert.ok(memory.sessionId);
  assert.deepEqual(memory.config, { model: "smart" });
  // A new manager and a new agent process, as after quitting and reopening Kairo.
  const after = harness(memory);
  try {
    after.chats.prepare("c1", tmpdir(), "fixture");
    while (!after.chats.config("c1")) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(after.chats.config("c1")?.[0]?.current, "smart");
    await after.chats.send("c1", tmpdir(), "fixture", "resumed?");
    await after.settled();
    assert.equal(after.saved.at(-1)?.text, "Resumed: yes");
  } finally {
    after.chats.close();
  }
});

test("a chat whose session is gone says so and starts fresh", async () => {
  const { chats, saved, settled } = harness({ sessionId: "gone-9", config: {} });
  try {
    await chats.send("c1", tmpdir(), "fixture", "resumed?");
    await settled();
    assert.equal(
      saved.find((event) => event.kind === "notice")?.text.includes("earlier conversation"),
      true,
    );
    assert.equal(saved.at(-1)?.text, "Resumed: no");
  } finally {
    chats.close();
  }
});

test("an agent without an ACP adapter is not supported", async () => {
  const { chats } = harness();
  assert.equal(chats.supports("codex"), false);
  await assert.rejects(chats.send("c1", tmpdir(), "codex", "hi"), /cannot chat in Kairo yet/);
});

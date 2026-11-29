import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ChatEvent } from "../../domain/chat.js";
import { AcpChats } from "./acp-chats.js";
import { AcpSession } from "./acp-session.js";

const fixture = {
  command: process.execPath,
  args: [fileURLToPath(new URL("./fixture-agent.js", import.meta.url))],
};

function harness(
  memory: { sessionId?: string; config: Record<string, string> } = { config: {} },
  extra: Partial<ConstructorParameters<typeof AcpChats>[0]> = {},
) {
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
    ...extra,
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
    // Only a conversation with a message in it is saved for resuming.
    assert.equal(memory.sessionId, undefined);
    await before.chats.send("c1", tmpdir(), "fixture", "hello");
    await before.settled();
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

test("opening a chat neither reports nor overwrites a conversation that cannot be resumed", async () => {
  const memory: { sessionId?: string; config: Record<string, string> } = {
    sessionId: "gone-9",
    config: {},
  };
  const { chats, saved } = harness(memory);
  try {
    chats.prepare("c1", tmpdir(), "fixture");
    while (!chats.config("c1")) await new Promise((resolve) => setTimeout(resolve, 10));
    // Nothing was sent, so there is nothing to warn about and the saved id stays as it was.
    assert.deepEqual(saved, []);
    assert.equal(memory.sessionId, "gone-9");
  } finally {
    chats.close();
  }
});

test("a chat whose session is gone says so when a message is sent, then saves the new conversation", async () => {
  const memory: { sessionId?: string; config: Record<string, string> } = {
    sessionId: "gone-9",
    config: {},
  };
  const { chats, saved, settled } = harness(memory);
  try {
    await chats.send("c1", tmpdir(), "fixture", "resumed?");
    await settled();
    assert.match(saved.find((event) => event.kind === "notice")?.text ?? "", /Session not found/);
    assert.notEqual(memory.sessionId, "gone-9");
  } finally {
    chats.close();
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

test("a new session is not told its own conversation again on later messages", async () => {
  const events: ChatEvent[] = [];
  const { chats, settled } = harness(undefined, {
    append: (_id, added, agentId) => {
      for (const event of added) events.push({ ...event, seq: events.length + 1 } as ChatEvent);
      return { agentId, events: [] };
    },
    history: () => events,
  });
  try {
    for (const text of ["one", "two", "three"]) {
      await chats.send("c1", tmpdir(), "fixture", text);
      await settled();
      // The fixture echoes exactly what it was sent, so any history added to it would show.
      assert.equal(events.at(-1)?.text, `You said: ${text}`);
    }
    assert.equal(events.filter((event) => event.kind === "notice").length, 0);
  } finally {
    chats.close();
  }
});

function withLocalCommands() {
  const saved: { kind: string; text: string }[] = [];
  const chats = new AcpChats({
    append: (_id, events, agentId) => {
      saved.push(...events.map((event) => ({ kind: event.kind, text: event.text })));
      return { agentId, events: [] };
    },
    changed: () => {},
    command: (agentId) => (agentId === "fixture" ? fixture : undefined),
    localCommands: (agentId) =>
      agentId === "fixture"
        ? [
            {
              name: "plan",
              description: "Switch to Plan mode",
              configId: "mode",
              value: "plan",
              label: "Plan mode",
            },
            {
              name: "odd",
              description: "A mode that is not there",
              configId: "mode",
              value: "missing",
              label: "Odd mode",
            },
            // The fixture agent offers /compact itself, so its own version must win.
            {
              name: "compact",
              description: "Kairo's copy",
              configId: "mode",
              value: "plan",
              label: "Compact",
            },
          ]
        : [],
  });
  return { chats, saved };
}

test("Kairo's own commands come first, and the agent's own command of the same name wins", async () => {
  const { chats } = withLocalCommands();
  try {
    chats.prepare("c1", tmpdir(), "fixture");
    while (!chats.config("c1") || !chats.commands("c1")?.some((c) => c.name === "review"))
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(
      chats.commands("c1")?.map((command) => command.name),
      ["plan", "odd", "compact", "review"],
    );
    assert.equal(
      chats.commands("c1")?.find((c) => c.name === "compact")?.description,
      "Summarise the conversation so far",
    );
  } finally {
    chats.close();
  }
});

test("a Kairo command changes the agent's setting and is not sent to the agent", async () => {
  const { chats, saved } = withLocalCommands();
  try {
    assert.equal(await chats.runLocal("c1", tmpdir(), "fixture", "/plan"), true);
    assert.equal(chats.config("c1")?.find((option) => option.id === "mode")?.current, "plan");
    assert.deepEqual(saved, [{ kind: "switch", text: "Plan mode" }]);
    assert.equal(chats.live("c1"), undefined);
  } finally {
    chats.close();
  }
});

test("a Kairo command the agent cannot honour says so, and other text goes to the agent", async () => {
  const { chats, saved } = withLocalCommands();
  try {
    assert.equal(await chats.runLocal("c1", tmpdir(), "fixture", "/odd"), true);
    assert.deepEqual(saved, [{ kind: "notice", text: "Odd mode is not available here." }]);
    assert.equal(await chats.runLocal("c1", tmpdir(), "fixture", "hello"), false);
    assert.equal(await chats.runLocal("c1", tmpdir(), "fixture", "/review main"), false);
    assert.equal(await chats.runLocal("c1", tmpdir(), "fixture", "/unknown"), false);
    // The agent's own /compact is used, not Kairo's copy (once the agent has listed its commands).
    while (!chats.commands("c1")?.some((command) => command.name === "review"))
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(await chats.runLocal("c1", tmpdir(), "fixture", "/compact"), false);
  } finally {
    chats.close();
  }
});

test("an agent with no profile has no Kairo commands", () => {
  const { chats } = withLocalCommands();
  try {
    chats.prepare("c9", tmpdir(), "codex");
    assert.equal(chats.commands("c9"), undefined);
  } finally {
    chats.close();
  }
});

test("an agent without an ACP adapter is not supported", async () => {
  const { chats } = harness();
  assert.equal(chats.supports("codex"), false);
  await assert.rejects(chats.send("c1", tmpdir(), "codex", "hi"), /cannot chat in Kairo yet/);
});

const offered = [
  {
    id: "model",
    name: "Model",
    category: "model",
    current: "fast",
    values: [
      { value: "fast", name: "Fast" },
      { value: "smart", name: "Smart" },
    ],
  },
  {
    id: "mode",
    name: "Mode",
    category: "mode",
    current: "default",
    values: [
      { value: "default", name: "Manual" },
      { value: "plan", name: "Plan" },
    ],
  },
];

test("an agent's settings show before it has started, with this chat's own choices", async () => {
  const saved: string[] = [];
  const { chats, settled } = harness(
    { config: { model: "smart" } },
    {
      cachedConfig: () => offered,
      saveConfigOptions: (agentId) => saved.push(agentId),
    },
  );
  try {
    assert.equal(chats.config("c1"), undefined, "nothing is known before the chat is opened");
    chats.prepare("c1", tmpdir(), "fixture");
    const early = chats.config("c1");
    assert.deepEqual(
      early?.map((option) => [option.id, option.current]),
      [
        ["model", "smart"],
        ["mode", "default"],
      ],
    );
    // Once the agent is up its own list takes over, and what it offered is saved for next time.
    while (!saved.length) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(saved, ["fixture"]);
    await settled();
  } finally {
    chats.close();
  }
});

test("a setting picked while the agent is starting is applied once it is up", async () => {
  const { chats, settled } = harness({ config: {} }, { cachedConfig: () => offered });
  try {
    chats.prepare("c1", tmpdir(), "fixture");
    await chats.setConfig("c1", "model", "smart");
    assert.equal(chats.config("c1")?.find((option) => option.id === "model")?.current, "smart");
    await assert.rejects(() => chats.setConfig("c1", "model", "nope"), /not running yet/);
    await chats.send("c1", tmpdir(), "fixture", "which model");
    await settled();
    assert.equal(chats.config("c1")?.find((option) => option.id === "model")?.current, "smart");
  } finally {
    chats.close();
  }
});

test("a chat reports what its agent is doing: working, stalled, needing you, failed, then idle", async () => {
  const { chats, settled } = harness({ config: {} }, { stallMs: 150 });
  const wait = async (ready: () => boolean) => {
    for (let tries = 0; tries < 300 && !ready(); tries++)
      await new Promise((resolve) => setTimeout(resolve, 10));
  };
  try {
    assert.equal(chats.status("c1"), undefined, "nothing is known before the agent runs");
    await chats.send("c1", tmpdir(), "fixture", "slow work");
    await wait(() => chats.status("c1")?.state === "working");
    assert.equal(chats.status("c1")?.state, "working");
    // Silent for longer than the limit counts as stalled.
    assert.equal(chats.status("c1", Date.now() + 1000)?.state, "stalled");
    await chats.cancel("c1");
    await settled();
    assert.equal(chats.status("c1"), undefined, "a stopped agent is just idle");

    await chats.send("c1", tmpdir(), "fixture", "ask please");
    await wait(() => chats.status("c1")?.state === "needs_you");
    const waiting = chats.status("c1");
    assert.equal(waiting?.state, "needs_you");
    assert.equal(waiting?.detail, "Write notes.txt");
    assert.equal(waiting?.approval?.options.length, 2);
    chats.answer("c1", waiting!.approval!.id, "allow");
    await settled();

    await chats.send("c1", tmpdir(), "fixture", "fail now");
    await settled();
    const failed = chats.status("c1");
    assert.equal(failed?.state, "failed");
    assert.match(failed?.detail ?? "", /failed on purpose/);
    // Sending again clears the failure.
    await chats.send("c1", tmpdir(), "fixture", "hello");
    await settled();
    assert.equal(chats.status("c1"), undefined);
  } finally {
    chats.close();
  }
});

test("a question the agent asks shows as needing the user", async () => {
  const { chats } = harness();
  try {
    const answer = chats.ask("c1", "Which colour?", ["red", "blue"]);
    const status = chats.status("c1");
    assert.equal(status?.state, "needs_you");
    assert.deepEqual(status?.question, { text: "Which colour?", options: ["red", "blue"] });
    chats.answerQuestion("c1", "red");
    assert.equal(await answer, "red");
    assert.equal(chats.status("c1"), undefined);
  } finally {
    chats.close();
  }
});

test("an agent running a long silent command is working, not stalled, and says what it runs", async () => {
  const { chats, settled } = harness({ config: {} }, { stallMs: 100 });
  const wait = async (ready: () => boolean) => {
    for (let tries = 0; tries < 300 && !ready(); tries++)
      await new Promise((resolve) => setTimeout(resolve, 10));
  };
  try {
    await chats.send("c1", tmpdir(), "fixture", "build the project");
    await wait(() => chats.status("c1")?.detail === "Running pnpm build");
    const running = chats.status("c1");
    assert.equal(running?.state, "working");
    assert.equal(running?.detail, "Running pnpm build");
    // Much longer than the stall limit with nothing in flight would be a stall; with a command
    // running it is not.
    assert.equal(chats.status("c1", Date.now() + 60_000)?.state, "working");
    // The row's age is how long the command has run.
    assert.ok(running!.since <= Date.now());
    await settled();
    assert.equal(chats.status("c1"), undefined, "finished: idle again, nothing left in flight");
  } finally {
    chats.close();
  }
});

test("a command left running in the background keeps the agent working until it finishes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kairo-background-"));
  const file = join(dir, "task.output");
  await writeFile(file, "building…\n");
  const { chats, settled } = harness({ config: {} }, { backgroundPollMs: 30 });
  const wait = async (ready: () => boolean) => {
    for (let tries = 0; tries < 300 && !ready(); tries++)
      await new Promise((resolve) => setTimeout(resolve, 10));
  };
  try {
    await chats.send("c1", tmpdir(), "fixture", `bg ${file}`);
    await settled();
    // The turn is over, but the command is not.
    const status = chats.status("c1");
    assert.equal(status?.state, "working");
    assert.equal(status?.detail, "Running in the background: pnpm test");
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(chats.status("c1")?.state, "working", "still running after several looks");
    // The command's output file gets an exit line when it finishes.
    await writeFile(file, "building…\nall passed\n\n[exited with code 0]\n");
    await wait(() => chats.status("c1") === undefined);
    assert.equal(chats.status("c1"), undefined);
  } finally {
    chats.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("background commands end with their agent's process", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kairo-background-"));
  const file = join(dir, "task.output");
  await writeFile(file, "running\n");
  const { chats, settled } = harness({ config: {} });
  try {
    await chats.send("c1", tmpdir(), "fixture", `bg ${file}`);
    await settled();
    assert.equal(chats.status("c1")?.state, "working");
    chats.closeChat("c1");
    assert.equal(chats.status("c1"), undefined);
  } finally {
    chats.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("what the agent says on its own after a turn is saved, not lost", async () => {
  const { chats, saved, settled } = harness();
  try {
    await chats.send("c1", tmpdir(), "fixture", "wake me");
    await settled();
    for (let tries = 0; tries < 300 && saved.length < 3; tries++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(saved, [
      { kind: "user", text: "wake me" },
      { kind: "agent", text: "ok" },
      { kind: "agent", text: "The background job finished." },
    ]);
  } finally {
    chats.close();
  }
});

test("each tool call is saved as one record that fills in as its updates arrive", async () => {
  const records = new Map<string, import("../../domain/chat.js").ChatToolCall>();
  const { chats, settled } = harness(
    { config: {} },
    { saveTool: (_chat, call) => records.set(call.id, call) },
  );
  try {
    await chats.send("c1", tmpdir(), "fixture", "build it");
    await settled();
    const call = records.get("t-build");
    assert.equal(call?.command, "pnpm build");
    assert.equal(call?.description, "Build the project");
    assert.equal(call?.kind, "execute");
    assert.equal(call?.status, "completed");
    assert.equal(call?.output, "built in 1.2s");
    assert.ok(call!.finishedAt! >= call!.startedAt);
  } finally {
    chats.close();
  }
});

test("a call that is cut off by stopping the agent is saved as interrupted", async () => {
  const records = new Map<string, import("../../domain/chat.js").ChatToolCall>();
  const { chats, settled } = harness(
    { config: {} },
    { saveTool: (_chat, call) => records.set(call.id, call) },
  );
  try {
    await chats.send("c1", tmpdir(), "fixture", "build it");
    for (let tries = 0; tries < 300 && records.get("t-build")?.command !== "pnpm build"; tries++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(records.get("t-build")?.status, "running");
    await chats.cancel("c1");
    await settled();
    assert.equal(records.get("t-build")?.status, "interrupted");
  } finally {
    chats.close();
  }
});

test("a background command's record says it was started in the background and when it ended", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kairo-background-"));
  const file = join(dir, "task.output");
  await writeFile(file, "running\n");
  const records = new Map<string, import("../../domain/chat.js").ChatToolCall>();
  const { chats, settled } = harness(
    { config: {} },
    { saveTool: (_chat, call) => records.set(call.id, call), backgroundPollMs: 30 },
  );
  try {
    await chats.send("c1", tmpdir(), "fixture", `bg ${file}`);
    await settled();
    const started = records.get("t-bg");
    assert.equal(started?.background, true);
    assert.equal(started?.status, "completed");
    assert.equal(started?.outputFile, file);
    assert.equal(started?.endedAt, undefined, "still running");
    await writeFile(file, "ok\n[exited with code 3]\n");
    for (let tries = 0; tries < 300 && !records.get("t-bg")?.endedAt; tries++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(records.get("t-bg")?.exitCode, 3);
    assert.ok(records.get("t-bg")?.endedAt);
  } finally {
    chats.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("probing an agent saves what it offers without starting a chat", async () => {
  const saved: string[] = [];
  const { chats, changes } = harness(
    { config: {} },
    { saveConfigOptions: (agentId, options) => saved.push(`${agentId}:${options.length}`) },
  );
  try {
    await chats.probe("fixture", tmpdir());
    assert.deepEqual(saved, ["fixture:2"]);
    assert.equal(chats.live("c1"), undefined);
    assert.deepEqual(changes, [], "no chat is involved");
  } finally {
    chats.close();
  }
});

test("a chat's agent starts with its last model, and picking one remembers it", async () => {
  const picks: string[] = [];
  let started = false;
  const { chats, settled } = harness(
    { config: {} },
    {
      cachedConfig: () => offered,
      saveConfigOptions: () => (started = true),
      agentChoices: () => ({ model: "smart", mode: "plan" }),
      saveAgentChoice: (agentId, id, value) => picks.push(`${agentId} ${id}=${value}`),
    },
  );
  try {
    chats.prepare("c1", tmpdir(), "fixture");
    const shown = () => chats.config("c1")?.find((option) => option.id === "model")?.current;
    assert.equal(shown(), "smart", "the last pick shows before the agent is up");
    while (!started) await new Promise((resolve) => setTimeout(resolve, 10));
    await chats.setConfig("c1", "model", "fast");
    assert.equal(shown(), "fast", "a pick shows at once");
    await chats.setConfig("c1", "mode", "default");
    assert.deepEqual(picks, ["fixture model=fast"], "only model and effort are remembered");
    await chats.send("c1", tmpdir(), "fixture", "which model");
    await settled();
  } finally {
    chats.close();
  }
});

test("a chat whose agent is being probed waits for the probe instead of starting a second copy", async () => {
  const order: string[] = [];
  const { chats } = harness(
    { config: {} },
    {
      start: async (...args) => {
        order.push("start");
        const session = await AcpSession.start(...args);
        order.push("up");
        return session;
      },
    },
  );
  try {
    const probe = chats.probe("fixture", tmpdir());
    chats.prepare("c1", tmpdir(), "fixture");
    await probe;
    while (order.length < 4) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(order, ["start", "up", "start", "up"]);
  } finally {
    chats.close();
  }
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("switching agents before a message replaces the connected agent", async () => {
  const started: string[] = [];
  const { chats } = harness(
    { config: {} },
    {
      command: (agentId) => ({ ...fixture, env: { KAIRO_FIXTURE_NAME: agentId } }),
      start: (command, ...rest) => {
        started.push(command.env!.KAIRO_FIXTURE_NAME!);
        return AcpSession.start(command, ...rest);
      },
    },
  );
  try {
    chats.prepare("c1", tmpdir(), "fixture");
    for (let wait = 0; wait < 300 && !chats.config("c1"); wait++) await pause(10);
    chats.prepare("c1", tmpdir(), "other");
    assert.equal(chats.agentOf("c1"), "other");
    for (let wait = 0; wait < 300 && !chats.config("c1"); wait++) await pause(10);
    chats.prepare("c1", tmpdir(), "other");
    assert.deepEqual(started, ["fixture", "other"]);
  } finally {
    chats.close();
  }
});

test("what an agent says before the first message is not added to the chat", async () => {
  const { chats, saved } = harness(
    { config: {} },
    { command: () => ({ ...fixture, env: { KAIRO_FIXTURE_STARTUP_WARNING: "1" } }) },
  );
  try {
    chats.prepare("c1", tmpdir(), "fixture");
    // Past the delay after which unprompted text would have been saved.
    await pause(1500);
    assert.deepEqual(saved, []);
  } finally {
    chats.close();
  }
});

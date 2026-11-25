import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SqliteTerminalSessionStore } from "../persistence/sqlite-terminal-session-store.js";
import { AcpChats } from "./acp-chats.js";

const fixture = {
  command: process.execPath,
  args: [fileURLToPath(new URL("./fixture-agent.js", import.meta.url))],
};

async function setup() {
  const forget = { on: false };
  const dir = await mkdtemp(join(tmpdir(), "kairo-handoff-"));
  const store = await SqliteTerminalSessionStore.open(join(dir, "kairo.sqlite"));
  const directory = join(dir, "chat");
  mkdirSync(directory);
  const chat = store.registerWorkspace({
    repositoryPath: dir,
    directory,
    kind: "folder",
    managed: false,
    chat: true,
    name: "chat",
  });
  const chats = new AcpChats({
    append: (id, events, agentId) => store.appendChat(id, events, agentId),
    changed: () => {},
    command: (agentId) => (agentId.startsWith("fixture") ? fixture : undefined),
    loadState: (id) => store.chatAgentState(id),
    saveSession: (id, agentId, sessionId) => store.saveChatAgentSession(id, agentId, sessionId),
    sessionFor: (id, agentId) => (forget.on ? undefined : store.chatAgentSession(id, agentId)),
    history: (id) => store.chatThread(id).events,
    handoffMark: (id, agentId) => store.chatHandoffMark(id, agentId),
    saveHandoff: (id, record) => store.saveChatHandoff(id, record),
  });
  const say = async (agentId: string, text: string) => {
    await chats.send(chat.id, directory, agentId, text);
    for (let wait = 0; wait < 300 && chats.live(chat.id); wait++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    const events = store.chatThread(chat.id).events;
    return {
      reply: events.filter((event) => event.kind === "agent").at(-1)?.text ?? "",
      notices: events.filter((event) => event.kind === "notice").map((event) => event.text),
    };
  };
  const done = async () => {
    chats.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  };
  // The agent process goes away, as when Kairo restarts.
  const restart = () => chats.closeChat(chat.id);
  return { say, done, forget, restart };
}

test("a second agent is told the whole conversation, and the first only what it missed", async () => {
  const { say, done } = await setup();
  try {
    await say("fixture", "hello");
    const second = await say("fixture2", "continue");
    assert.match(second.reply, /\[Kairo: conversation so far\]/);
    assert.match(second.reply, /User: hello\nfixture: You said: hello/);
    assert.match(second.reply, /The user's message:\s+continue$/);
    assert.match(second.notices.at(-1) ?? "", /Sent fixture2 the conversation so far: 2 items/);

    // The first agent resumes its own conversation and only hears of what the second did.
    const back = await say("fixture", "back again");
    assert.match(back.reply, /^You said: \[Kairo: conversation so far\]\nWhile you were not/);
    assert.match(back.reply, /\n\nUser: continue\nfixture2: /);

    // Nobody missed anything now, so the message goes through as it is.
    const plain = await say("fixture", "once more");
    assert.equal(plain.reply, "You said: once more");
    const again = await say("fixture2", "and you");
    assert.match(again.reply, /^You said: \[Kairo: conversation so far\]\nWhile you were not/);
    assert.match(again.reply, /\n\nUser: back again\n/);
  } finally {
    await done();
  }
});

test("an agent whose conversation is gone gets the whole history again", async () => {
  const { say, done, forget, restart } = await setup();
  try {
    await say("fixture", "first");
    await say("fixture", "second");
    forget.on = true;
    restart();
    const reply = await say("fixture", "third");
    assert.match(reply.reply, /This chat already has a conversation/);
    assert.match(reply.reply, /User: first\nfixture: You said: first\nUser: second/);
  } finally {
    await done();
  }
});

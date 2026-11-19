import assert from "node:assert/strict";
import test from "node:test";
import type { ChatEvent } from "../../domain/chat.js";
import { endsUnanswered, INTERRUPTED_NOTICE as INTERRUPTED } from "./interrupted.js";

const event = (kind: ChatEvent["kind"], text = ""): ChatEvent => ({
  id: text + kind,
  kind,
  text,
  createdAt: 0,
});

test("a message with no reply, and one that only got a handoff notice, are unanswered", () => {
  assert.equal(endsUnanswered([event("user", "hi")]), true);
  assert.equal(
    endsUnanswered([
      event("user", "hi"),
      event("notice", "Sent Claude the conversation so far: 2 items."),
    ]),
    true,
  );
  assert.equal(
    endsUnanswered([event("user", "hi"), event("tool_call"), event("permission")]),
    true,
  );
});

test("a reply, an error, an earlier answered turn or an empty chat are not unanswered", () => {
  assert.equal(endsUnanswered([event("user", "hi"), event("agent", "hello")]), false);
  assert.equal(
    endsUnanswered([event("user", "hi"), event("notice", "Claude failed: boom")]),
    false,
  );
  assert.equal(
    endsUnanswered([
      event("user", "a"),
      event("agent", "b"),
      event("user", "c"),
      event("notice", "x"),
    ]),
    false,
  );
  assert.equal(endsUnanswered([]), false);
  assert.equal(
    endsUnanswered([event("notice", "Sent Claude the conversation so far: 1 item.")]),
    false,
  );
});

test("a reply that was cut off is told only once", () => {
  const events = [event("user", "hi"), event("notice", INTERRUPTED)];
  assert.equal(endsUnanswered(events), false);
});

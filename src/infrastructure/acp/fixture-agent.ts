/**
 * A tiny ACP agent for tests and the verify harness, so no real agent or provider is needed.
 * It echoes each prompt back. A prompt starting with "ask" requests permission first, and one
 * starting with "fail" returns an error.
 */
import { Readable, Writable } from "node:stream";
import {
  PROTOCOL_VERSION,
  RequestError,
  agent,
  methods,
  ndJsonStream,
} from "@agentclientprotocol/sdk";

let counter = 0;

agent({ name: "kairo-fixture-agent" })
  .onRequest(methods.agent.initialize, () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: {},
  }))
  .onRequest(methods.agent.session.new, () => ({ sessionId: `fixture-${++counter}` }))
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const text = params.prompt.map((block) => (block.type === "text" ? block.text : "")).join("");
    if (text.startsWith("fail"))
      throw new RequestError(-32603, "The fixture agent failed on purpose.");
    const say = (message: string) =>
      client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: message } },
      });
    if (text.startsWith("ask")) {
      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tool-1",
          title: "Write notes.txt",
          kind: "edit",
          status: "pending",
        },
      });
      const response = await client.request(methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: { toolCallId: "tool-1", title: "Write notes.txt" },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      });
      const allowed =
        response.outcome.outcome === "selected" && response.outcome.optionId === "allow";
      await say(allowed ? "Done." : "Understood, I did not write it.");
      return { stopReason: "end_turn" };
    }
    await say("You said: ");
    await say(text);
    return { stopReason: "end_turn" };
  })
  .connect(
    ndJsonStream(
      Writable.toWeb(process.stdout),
      Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
    ),
  );

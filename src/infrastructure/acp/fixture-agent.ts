/**
 * A tiny ACP agent for tests and the verify harness, so no real agent or provider is needed.
 * It echoes each prompt back. A prompt starting with "ask" requests permission first, and one
 * starting with "fail" returns an error. It offers a "model" setting; "which model" reports it, and "resumed" says whether the session was resumed.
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
const resumedIds = new Set<string>();
const current: Record<string, string> = { model: "fast", mode: "default" };
const configOptions = () => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select" as const,
    currentValue: current.model!,
    options: [
      { value: "fast", name: "Fast" },
      { value: "smart", name: "Smart" },
    ],
  },
  {
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select" as const,
    currentValue: current.mode!,
    options: [
      { value: "default", name: "Manual" },
      { value: "plan", name: "Plan" },
    ],
  },
];

agent({ name: "kairo-fixture-agent" })
  .onRequest(methods.agent.initialize, () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: { sessionCapabilities: { resume: {} } },
  }))
  .onRequest(methods.agent.session.new, async ({ client }) => {
    const sessionId = `fixture-${++counter}`;
    // Sent just after the session exists, as real agents do.
    setTimeout(() => {
      void client.notify(methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [
            { name: "compact", description: "Summarise the conversation so far" },
            { name: "review", description: "Review a change", input: { hint: "branch or PR" } },
          ],
        },
      });
    }, 20);
    return { sessionId, configOptions: configOptions() };
  })
  .onRequest(methods.agent.session.resume, ({ params }) => {
    // Ids starting with "gone-" model a conversation the agent no longer has.
    if (params.sessionId.startsWith("gone-")) throw new RequestError(-32002, "Session not found.");
    resumedIds.add(params.sessionId);
    return { configOptions: configOptions() };
  })
  .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
    if (typeof params.value === "string" && params.configId in current)
      current[params.configId] = params.value;
    return { configOptions: configOptions() };
  })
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
    if (text.startsWith("resumed")) {
      await say(`Resumed: ${resumedIds.has(params.sessionId) ? "yes" : "no"}`);
      return { stopReason: "end_turn" };
    }
    if (text.startsWith("which model")) {
      await say(`Model: ${current.model}`);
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

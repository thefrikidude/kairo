/**
 * A tiny ACP agent for tests and the verify harness, so no real agent or provider is needed.
 * It echoes each prompt back. A prompt starting with "ask" requests permission first, and one
 * starting with "fail" returns an error, and one starting with "slow" takes about a second unless stopped; "tools?" lists the tool servers it was given, and "call <tool> <json>" calls one. It offers a "model" setting; "which model" reports it, and "resumed" says whether the session was resumed.
 */
import { Readable, Writable } from "node:stream";
import {
  type McpServer,
  PROTOCOL_VERSION,
  RequestError,
  agent,
  methods,
  ndJsonStream,
} from "@agentclientprotocol/sdk";

let counter = 0;
// The tool servers the client offered, so a test can see what the agent was given.
let toolServers: string[] = [];
let toolServer: { url: string; headers: { name: string; value: string }[] } | undefined;
const cancelled = new Set<string>();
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

function useToolServers(servers: McpServer[]): void {
  toolServers = servers.map((server) => server.name);
  const first = servers[0];
  toolServer = first && "url" in first ? first : undefined;
}

agent({ name: "kairo-fixture-agent" })
  .onRequest(methods.agent.initialize, () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: { sessionCapabilities: { resume: {} }, mcpCapabilities: { http: true } },
  }))
  .onRequest(methods.agent.session.new, async ({ client, params }) => {
    useToolServers(params.mcpServers);
    const sessionId = `fixture-${++counter}`;
    // Sent just after the session exists, as real agents do.
    setTimeout(() => {
      // Models an adapter that reports a start-up warning as if the agent had said it.
      if (process.env.KAIRO_FIXTURE_STARTUP_WARNING)
        void client.notify(methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Warning: could not update a plugin list." },
          },
        });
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
    useToolServers(params.mcpServers ?? []);
    return { configOptions: configOptions() };
  })
  .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
    if (typeof params.value === "string" && params.configId in current)
      current[params.configId] = params.value;
    return { configOptions: configOptions() };
  })
  .onNotification(methods.agent.session.cancel, ({ params }) => {
    cancelled.add(params.sessionId);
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
    if (text.startsWith("codex edit")) {
      // An edit as a diff and a command that exits with an error, the way Codex reports them.
      const tool = (id: string, fields: Record<string, unknown>) =>
        client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { toolCallId: id, ...fields } as never,
        });
      await tool("t-edit", {
        sessionUpdate: "tool_call",
        title: "Editing files",
        kind: "edit",
        status: "in_progress",
        content: [{ type: "diff", path: "/p/d.txt", oldText: "a\n", newText: "b\nc\n" }],
      });
      await tool("t-edit", { sessionUpdate: "tool_call_update", status: "completed" });
      await tool("t-fail", { sessionUpdate: "tool_call", title: "false", kind: "execute" });
      await tool("t-fail", {
        sessionUpdate: "tool_call_update",
        status: "completed",
        _meta: { terminal_exit: { exit_code: 2 } },
      });
      await say("done");
      return { stopReason: "end_turn" };
    }
    if (text.startsWith("pieces")) {
      // Streams a command's output in _meta pieces, the way Codex does, with nothing in content.
      const tool = (fields: Record<string, unknown>) =>
        client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { toolCallId: "t-pieces", ...fields } as never,
        });
      await tool({
        sessionUpdate: "tool_call",
        title: "echo hi",
        kind: "execute",
        status: "in_progress",
      });
      await tool({
        sessionUpdate: "tool_call_update",
        _meta: { terminal_output_delta: { data: "hi\n" } },
      });
      await tool({
        sessionUpdate: "tool_call_update",
        status: "completed",
        _meta: { terminal_output_delta: { data: "there\n" } },
      });
      await say("done");
      return { stopReason: "end_turn" };
    }
    if (text.startsWith("bg ")) {
      // "bg <output file>": starts a command in the background; the call completes at once.
      const file = text.slice(3).trim();
      const update = (fields: Record<string, unknown>) =>
        client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: "tool_call_update", toolCallId: "t-bg", ...fields } as never,
        });
      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "t-bg",
          title: "Terminal",
          kind: "execute",
          status: "pending",
        },
      });
      await update({
        title: "pnpm test",
        rawInput: {
          command: "pnpm test",
          description: "Run the tests",
          run_in_background: true,
        },
      });
      await update({
        status: "completed",
        rawOutput: `Command running in background with ID: bg1. Output is being written to: ${file}.`,
      });
      await say("started");
      return { stopReason: "end_turn" };
    }
    if (text.startsWith("wake")) {
      // Answers, then speaks up on its own a moment later, as an agent does when a job finishes.
      await say("ok");
      setTimeout(() => {
        void client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "The background job finished." },
          },
        });
      }, 150);
      return { stopReason: "end_turn" };
    }
    if (text.startsWith("build")) {
      // A long shell command that prints nothing: tool_call, a title and input, then a late finish.
      const update = (fields: Record<string, unknown>) =>
        client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: "tool_call_update", toolCallId: "t-build", ...fields } as never,
        });
      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "t-build",
          title: "Terminal",
          kind: "execute",
          status: "pending",
        },
      });
      await update({
        title: "pnpm build",
        rawInput: { command: "pnpm build", description: "Build the project" },
      });
      for (let tick = 0; tick < 50 && !cancelled.has(params.sessionId); tick++)
        await new Promise((resolve) => setTimeout(resolve, 20));
      if (cancelled.delete(params.sessionId)) return { stopReason: "cancelled" };
      await update({ status: "completed", rawOutput: "built in 1.2s" });
      await say("Built.");
      return { stopReason: "end_turn" };
    }
    if (text.startsWith("slow")) {
      // About a second of work that Stop interrupts, for tests of waiting and cancelling.
      for (let tick = 0; tick < 50 && !cancelled.has(params.sessionId); tick++)
        await new Promise((resolve) => setTimeout(resolve, 20));
      if (cancelled.delete(params.sessionId)) return { stopReason: "cancelled" };
      await say("Slow done.");
      return { stopReason: "end_turn" };
    }
    if (text.startsWith("call ")) {
      // "call <tool> <json arguments>": uses the tool server like a real agent would.
      const [, tool, ...rest] = text.split(" ");
      if (!toolServer) {
        await say("No tool server.");
        return { stopReason: "end_turn" };
      }
      const response = await fetch(toolServer.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...Object.fromEntries(toolServer.headers.map((h) => [h.name, h.value])),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: tool, arguments: JSON.parse(rest.join(" ") || "{}") },
        }),
      });
      const body = (await response.json()) as { result: { content: { text: string }[] } };
      await say(body.result.content[0]!.text);
      return { stopReason: "end_turn" };
    }
    if (text.startsWith("cwd?")) {
      await say(`Cwd: ${process.cwd()}`);
      return { stopReason: "end_turn" };
    }
    if (text.startsWith("tools?")) {
      await say(`Tools: ${toolServers.join(",") || "none"}`);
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

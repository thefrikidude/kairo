import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

/** The agent that is calling, as the server worked out from its token. */
export type McpScope = { chatId: string };

export type McpTool = {
  name: string;
  description: string;
  /** JSON Schema for the arguments. */
  inputSchema: Record<string, unknown>;
  /** The result is sent back as JSON text; a thrown error is reported to the agent as a tool error. */
  handler(scope: McpScope, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
};

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: unknown };

const BODY_LIMIT = 1_000_000;

/**
 * A small MCP server over HTTP (JSON replies only, no streaming) on the loopback interface.
 * It exists so a chat's agent can call Kairo's tools; every request must carry a bearer token
 * that `authenticate` accepts, because any local process can reach a loopback port.
 */
export class McpServer {
  private server?: Server;
  private starting?: Promise<string>;

  constructor(
    private readonly tools: McpTool[],
    private readonly authenticate: (token: string) => McpScope | undefined,
  ) {}

  /** Starts listening once; resolves with the URL agents connect to. */
  listen(): Promise<string> {
    this.starting ??= new Promise<string>((resolve, reject) => {
      const server = createServer((req, res) => void this.handle(req, res));
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") return reject(new Error("No MCP port."));
        this.server = server;
        resolve(`http://127.0.0.1:${address.port}/mcp`);
      });
    });
    return this.starting;
  }

  close(): void {
    this.server?.closeAllConnections();
    this.server?.close();
    this.server = undefined;
    this.starting = undefined;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reply = (status: number, body?: unknown) => {
      if (res.headersSent) return;
      res.writeHead(status, body === undefined ? {} : { "content-type": "application/json" });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (req.method !== "POST" || req.url?.split("?")[0] !== "/mcp") return reply(405);
    const header = req.headers.authorization ?? "";
    const scope = header.startsWith("Bearer ") ? this.authenticate(header.slice(7)) : undefined;
    if (!scope) return reply(401, { error: "A valid token is required." });

    let message: Rpc | Rpc[];
    try {
      message = JSON.parse(await body(req)) as Rpc | Rpc[];
    } catch {
      return reply(400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Bad JSON." },
      });
    }
    // A client that goes away (or an agent that gives up on a call) ends the work it asked for.
    const aborted = new AbortController();
    res.once("close", () => aborted.abort());
    const answers = (
      await Promise.all(
        (Array.isArray(message) ? message : [message]).map((item) =>
          this.call(scope, item, aborted.signal),
        ),
      )
    ).filter((answer) => answer !== undefined);
    if (!answers.length) return reply(202);
    reply(200, Array.isArray(message) ? answers : answers[0]);
  }

  /** One JSON-RPC message; notifications (no id) get no answer. */
  private async call(scope: McpScope, message: Rpc, signal: AbortSignal): Promise<unknown> {
    const id = message.id ?? null;
    const ok = (result: unknown) =>
      message.id === undefined ? undefined : { jsonrpc: "2.0", id, result };
    const fail = (code: number, text: string) =>
      message.id === undefined ? undefined : { jsonrpc: "2.0", id, error: { code, message: text } };
    const params = (message.params ?? {}) as Record<string, unknown>;
    switch (message.method) {
      case "initialize":
        return ok({
          // Answer with the version the client asked for; the tools used here have not changed.
          protocolVersion:
            typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "kairo", version: "0.1.0" },
        });
      case "ping":
        return ok({});
      case "tools/list":
        return ok({
          tools: this.tools.map(({ name, description, inputSchema }) => ({
            name,
            description,
            inputSchema,
          })),
        });
      case "tools/call": {
        const tool = this.tools.find((item) => item.name === params.name);
        if (!tool) return fail(-32602, `Unknown tool: ${String(params.name)}`);
        try {
          const value = await tool.handler(
            scope,
            (params.arguments ?? {}) as Record<string, unknown>,
            signal,
          );
          return ok({ content: [{ type: "text", text: JSON.stringify(value) }] });
        } catch (error) {
          return ok({
            isError: true,
            content: [
              { type: "text", text: error instanceof Error ? error.message : String(error) },
            ],
          });
        }
      }
      default:
        // Notifications such as `notifications/initialized` arrive without an id.
        return message.id === undefined ? undefined : fail(-32601, "Method not found.");
    }
  }
}

function body(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        reject(new Error("Request too large."));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

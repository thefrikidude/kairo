import { createInterface } from "node:readline";
import { createDesktopRuntime, type DesktopRequest } from "./index.js";

const methods = new Set([
  "bootstrap",
  "sessions:archived",
  "workspace:operation",
  "terminal:list",
  "terminal:create",
  "terminal:attach",
  "terminal:detach",
  "terminal:ack",
  "terminal:write",
  "terminal:resize",
  "terminal:close",
  "terminal:rename",
  "chat:thread",
  "chat:overview",
  "usage:get",
  "usage:refresh",
  "chat:background-output",
  "chat:append",
  "chat:send",
  "chat:prepare",
  "chat:config",
  "chat:answer",
  "chat:cancel",
  "chat:import",
  "workspace:open",
  "project:remove",
  "chat:create",
  "workspace:delete",
  "workspace:select",
  ...[
    "create",
    "preferences",
    "refs",
    "refresh",
    "rename",
    "pin",
    "archive",
    "restore",
    "tab",
    "cancel",
    "retry",
  ].map((action) => `workspace:${action}`),
  "session:open",
  "session:new",
  "session:start",
  "session:stop",
  "session:native",
  "session:rename",
  "session:archive",
  "session:restore",
  "session:delete",
  "sessions:delete-archived",
  "worktrees:list",
  "worktrees:remove",
  "agents:refresh",
  "agents:homepage",
  "workspace:directory",
  "workspace:snapshot",
  "workspace:search",
  "workspace:review",
  "workspace:diff",
  "workspace:cursor-path",
  "shutdown",
]);

function output(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function parseRequest(line: string): DesktopRequest | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const request = value as Record<string, unknown>;
  if (
    !Number.isSafeInteger(request.id) ||
    typeof request.method !== "string" ||
    !methods.has(request.method) ||
    !Array.isArray(request.args)
  )
    return undefined;
  return request as DesktopRequest;
}

const input = createInterface({ input: process.stdin });
const runtime = await createDesktopRuntime((event, payload) => output({ event, payload }), {
  probe: true,
});

try {
  await runtime.ready;
  output({ event: "ready", payload: undefined });
} catch (error) {
  output({ event: "ready_error", payload: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
}

input.on("line", (line) => {
  const request = parseRequest(line);
  if (!request) return;
  void runtime.dispatch(request).then(
    (result) => output({ id: request.id, result }),
    (error: unknown) =>
      output({ id: request.id, error: error instanceof Error ? error.message : String(error) }),
  );
});

input.on("close", () => {
  void runtime.close();
});

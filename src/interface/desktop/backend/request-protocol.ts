import type { DesktopRequest } from "./index.js";

/** The methods a client may call; anything else is dropped. */
export const methods = new Set([
  "bootstrap",
  "settings:orchestrator",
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
  "daemon:status",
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
  "workspace:details",
  "workspace:switch-branch",
  "workspace:commit",
  "workspace:push",
  "workspace:create-pr",
  "workspace:cursor-path",
  "shutdown",
]);

/** Reads one JSON line as a request, or undefined when it is not a valid one. */
export function parseRequest(line: string): DesktopRequest | undefined {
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

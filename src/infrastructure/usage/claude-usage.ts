import type { AgentUsage, UsageWindow } from "../../domain/usage.js";
import { AcpSession, type AcpCommand } from "../acp/acp-session.js";

const unescape = (text: string) => text.replace(/\\(.)/g, "$1").trim();

/**
 * Reads the limits out of the markdown the Claude adapter answers `/usage` with, lines such as
 * "**5-hour limit** — **37%** · resets in 2 hr". Anything else in the reply is ignored.
 */
export function parseClaudeUsage(markdown: string): Pick<AgentUsage, "plan" | "windows"> {
  const windows: UsageWindow[] = [];
  let plan: string | undefined;
  for (const line of markdown.split("\n")) {
    const subscription = /^>\s*Claude (.+?) subscription usage/.exec(line);
    if (subscription) plan = unescape(subscription[1]!);
    const limit = /^\*\*(.+?)\*\*\s+—\s+\*\*(\d+(?:\.\d+)?)%\*\*(.*)$/.exec(line);
    if (!limit) continue;
    const label = unescape(limit[1]!);
    windows.push({
      id: label.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      label: label.replace(/ limit$/i, "").replace(/ · /g, " "),
      usedPercent: Math.min(100, Number(limit[2])),
      resetText: unescape(limit[3]!.replace(/^\s*·\s*/, "")) || undefined,
    });
  }
  return { plan, windows };
}

/**
 * Asks Claude how much of its plan is used by starting its adapter and sending `/usage`, which
 * Claude Code answers itself without a model call.
 */
export async function readClaudeUsage(command: AcpCommand, directory: string): Promise<AgentUsage> {
  let reply = "";
  const session = await AcpSession.start(command, directory, {
    delta: (text) => (reply += text),
    item: () => {},
    permission: () => {},
  });
  try {
    await session.prompt("/usage");
  } finally {
    session.close();
  }
  const usage = parseClaudeUsage(reply);
  if (!usage.windows.length)
    throw new Error("Claude did not report any limits (they are not available for API keys).");
  return { agentId: "claude", ...usage, updatedAt: Date.now() };
}

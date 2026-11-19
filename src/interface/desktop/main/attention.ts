import type { AgentStatus } from "../../../domain/chat.js";

/** The states that need a person; the menu bar badge counts these. */
const urgent = (item: AgentStatus): boolean =>
  item.state === "needs_you" || item.state === "failed";

export type Attention = {
  /** Chats waiting on the user or that failed, longest-waiting first. */
  items: AgentStatus[];
  needYou: number;
  failed: number;
};

export function attention(statuses: AgentStatus[]): Attention {
  const items = statuses.filter(urgent).sort((a, b) => a.since - b.since);
  return {
    items,
    needYou: items.filter((item) => item.state === "needs_you").length,
    failed: items.filter((item) => item.state === "failed").length,
  };
}

/** The number shown beside the menu bar icon and on the Dock icon; nothing when all is well. */
export const badgeText = (summary: Attention): string =>
  summary.items.length ? String(summary.items.length) : "";

const subscripts = "₀₁₂₃₄₅₆₇₈₉";

/** The count as small lowered digits, which sit against the menu bar icon like a subscript. */
export function subscriptText(summary: Attention): string {
  const count = summary.items.length;
  if (!count) return "";
  return count > 9 ? `${subscripts[9]}₊` : subscripts[count]!;
}

export function tooltip(summary: Attention): string {
  if (!summary.items.length) return "Kairo is running";
  const parts = [
    summary.needYou ? `${summary.needYou} need you` : "",
    summary.failed ? `${summary.failed} failed` : "",
  ].filter(Boolean);
  return `Kairo: ${parts.join(", ")}`;
}

/** Identifies one occasion of an agent needing attention, so a new question notifies again. */
const occasion = (item: AgentStatus): string => `${item.id}:${item.state}:${item.since}`;

/**
 * Chats that need attention now and did not at the last look. `seen` is updated, so a chat is
 * announced once per occasion. The first look only learns what is already waiting: opening Kairo
 * must not announce everything that was pending before.
 */
export function announce(
  seen: Set<string> | undefined,
  summary: Attention,
): { fresh: AgentStatus[]; seen: Set<string> } {
  const now = new Set(summary.items.map(occasion));
  const fresh = seen ? summary.items.filter((item) => !seen.has(occasion(item))) : [];
  return { fresh, seen: now };
}

/** The words of one desktop notification. */
export function notice(
  item: AgentStatus,
  agentName: (id: string | undefined) => string,
): { title: string; body: string } {
  const who = agentName(item.agentId);
  const what = item.question?.text ?? item.approval?.title ?? item.detail ?? "";
  return {
    title: item.state === "failed" ? `${who} stopped with an error` : `${who} needs you`,
    body: `${item.title}${what ? `: ${what}` : ""}`.slice(0, 200),
  };
}

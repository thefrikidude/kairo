import type { AgentState, AgentStatus, TaskWorkspace } from "../../shared/api.js";
import type { WorkspaceTerminal } from "../../../../domain/workspace-terminal.js";

/** Tabs in the status popover, most urgent first. */
export const tabOrder: AgentState[] = ["needs_you", "failed", "working", "stalled", "idle"];

export const tabLabel: Record<AgentState, string> = {
  needs_you: "Need you",
  failed: "Failed",
  working: "Working",
  stalled: "Stalled",
  idle: "Idle",
};

export type Counts = Record<AgentState, number>;

export function countByState(items: AgentStatus[]): Counts {
  const counts: Counts = { needs_you: 0, failed: 0, working: 0, stalled: 0, idle: 0 };
  for (const item of items) counts[item.state]++;
  return counts;
}

/**
 * The rows of one tab. Agents that have waited longest come first, since they are the ones most
 * likely to be forgotten; idle agents show the most recently active first.
 */
export function itemsFor(items: AgentStatus[], state: AgentState): AgentStatus[] {
  return items
    .filter((item) => item.state === state)
    .sort((a, b) => (state === "idle" ? b.since - a.since : a.since - b.since));
}

/** The tab to show when the popover opens: the most urgent one that has anything in it. */
export function defaultTab(counts: Counts): AgentState {
  return tabOrder.find((state) => counts[state] > 0) ?? "idle";
}

export type Summary = { tone: AgentState | "none"; label: string };

/** What the always-visible pill says: the most urgent thing, with a count. */
export function summarise(counts: Counts): Summary {
  if (counts.needs_you) return { tone: "needs_you", label: `${counts.needs_you} need you` };
  if (counts.failed) return { tone: "failed", label: `${counts.failed} failed` };
  if (counts.stalled) return { tone: "stalled", label: `${counts.stalled} stalled` };
  if (counts.working) return { tone: "working", label: `${counts.working} working` };
  if (counts.idle) return { tone: "idle", label: `${counts.idle} idle` };
  return { tone: "none", label: "No agents" };
}

/** A short age such as "now", "4m", "3h" or "2d". */
export function ago(since: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - since) / 1000));
  if (seconds < 45) return "now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

/** How long an agent has been working, such as "Working 12s", "Working 4m" or "Working 2h". */
export function workingFor(since: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  if (seconds < 60) return `Working ${seconds}s`;
  if (seconds < 3600) return `Working ${Math.floor(seconds / 60)}m`;
  return `Working ${Math.floor(seconds / 3600)}h`;
}

/**
 * Agents running in terminals, one entry per workspace. Their state is guessed from the output
 * (see `TerminalActivity`), so every entry is marked as inferred.
 */
export function terminalStatuses(
  workspaces: TaskWorkspace[],
  terminals: WorkspaceTerminal[],
  since: (workspaceId: string) => number,
): AgentStatus[] {
  const items: AgentStatus[] = [];
  for (const workspace of workspaces) {
    if (workspace.archivedAt || workspace.removedAt) continue;
    const open = terminals.filter(
      (terminal) => terminal.workspaceId === workspace.id && terminal.state === "running",
    );
    if (!open.length) continue;
    const waiting = open.some((terminal) => terminal.activity === "waiting");
    const working = !waiting && open.some((terminal) => terminal.activity === "working");
    const state: AgentState = waiting ? "needs_you" : working ? "working" : "idle";
    items.push({
      id: workspace.id,
      source: "terminal",
      title:
        workspace.name ?? workspace.branch ?? workspace.directory.split("/").at(-1) ?? "Terminal",
      project: workspace.projectPath ? workspace.projectPath.split("/").at(-1) : "No project",
      state,
      detail: waiting
        ? "Waiting for you in the terminal"
        : working
          ? "Output is flowing"
          : `${open.length === 1 ? "A terminal is" : `${open.length} terminals are`} open`,
      since: since(workspace.id),
      inferred: true,
    });
  }
  return items;
}

/**
 * Whether an agent matches what the user typed in the search box. Every word has to appear in the
 * name, project, agent, or what it is doing, in any order and ignoring case.
 */
export function matchesQuery(item: AgentStatus, query: string, agent?: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const text = [
    item.title,
    item.project,
    agent,
    item.detail,
    item.question?.text,
    item.approval?.title,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return words.every((word) => text.includes(word));
}

/**
 * Runs `run` at once when asked, then at most once per `ms`: changes come in bursts (every
 * streamed chunk), so asks made during the wait are folded into one more run when it ends.
 * `stop` cancels the wait and forgets everything, so the same refresher can be asked again.
 */
export function throttledRefresh(run: () => void, ms: number): { refresh(): void; stop(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let queued = false;
  const refresh = (): void => {
    if (timer) {
      queued = true;
      return;
    }
    run();
    timer = setTimeout(() => {
      timer = undefined;
      if (queued) {
        queued = false;
        refresh();
      }
    }, ms);
  };
  const stop = (): void => {
    clearTimeout(timer);
    timer = undefined;
    queued = false;
  };
  return { refresh, stop };
}

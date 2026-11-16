import type { ChatToolCall } from "../../shared/api.js";

/** A chat message as the view holds it; a tool call also carries what it turned out to be. */
export type ActivityMessage = { id: string; role: string; text: string; tool?: ChatToolCall };

/** One tool call in the chat, with the calls it started (what a sub-agent did) nested inside. */
export type ToolItem = {
  id: string;
  /** What the chat journal says, which is only the adapter's first, generic title. */
  text: string;
  tool?: ChatToolCall;
  children: ToolItem[];
};

export type Row =
  | { kind: "message"; message: ActivityMessage }
  /** Tool calls that follow one another with nothing said in between. */
  | { kind: "tools"; id: string; items: ToolItem[] }
  /** A command left running in the background; it lives in the Background tasks panel. */
  | { kind: "background"; id: string; item: ToolItem };

/**
 * Turns the message list into rows: calls that run one after another become one group, a call that
 * belongs to another (a sub-agent's) nests inside it, and background commands stand apart.
 */
export function toRows(messages: ActivityMessage[]): Row[] {
  const rows: Row[] = [];
  const byId = new Map<string, ToolItem>();
  let group: Extract<Row, { kind: "tools" }> | undefined;
  for (const message of messages) {
    if (message.role !== "tool_call") {
      group = undefined;
      rows.push({ kind: "message", message });
      continue;
    }
    const item: ToolItem = { id: message.id, text: message.text, tool: message.tool, children: [] };
    if (message.tool) byId.set(message.tool.id, item);
    const parent = message.tool?.parentId ? byId.get(message.tool.parentId) : undefined;
    if (parent) {
      parent.children.push(item);
    } else if (message.tool?.background) {
      group = undefined;
      rows.push({ kind: "background", id: item.id, item });
    } else {
      if (!group) {
        group = { kind: "tools", id: item.id, items: [] };
        rows.push(group);
      }
      group.items.push(item);
    }
  }
  return rows;
}

/** Titles the adapter gives a call before it knows what the call is. */
const generic = new Set(["terminal", "read file", "task", "edit", "write", "search", "fetch"]);

const shorten = (text: string, limit: number): string =>
  text.length > limit ? `${text.slice(0, limit - 1)}…` : text;

/** The one line that says what a call is: its description, else its command, else its title. */
export function callLabel(item: ToolItem): string {
  const tool = item.tool;
  if (tool?.description) return shorten(tool.description, 120);
  if (tool?.command) return shorten(tool.command.replace(/\s+/g, " "), 120);
  const title = tool?.title;
  if (title && !generic.has(title.toLowerCase())) return shorten(title, 120);
  return item.text;
}

/** Whether a call is still going: only a call the journal has a record for can say so. */
export const isRunning = (item: ToolItem): boolean => item.tool?.status === "running";

type Noun = { key: string; past: string; ing: string; one: string; many: string };
const nouns: Noun[] = [
  { key: "execute", past: "Ran", ing: "Running", one: "command", many: "commands" },
  { key: "read", past: "Read", ing: "Reading", one: "file", many: "files" },
  { key: "edit", past: "Edited", ing: "Editing", one: "file", many: "files" },
  { key: "search", past: "Searched", ing: "Searching", one: "query", many: "queries" },
  { key: "fetch", past: "Fetched", ing: "Fetching", one: "page", many: "pages" },
  { key: "agent", past: "Ran", ing: "Running", one: "sub-agent", many: "sub-agents" },
  { key: "other", past: "Used", ing: "Using", one: "tool", many: "tools" },
];

function nounKey(item: ToolItem): string {
  const tool = item.tool;
  if (tool?.name === "Agent") return "agent";
  switch (tool?.kind) {
    case "execute":
    case "read":
    case "search":
    case "fetch":
      return tool.kind;
    case "edit":
    case "delete":
    case "move":
      return "edit";
    default:
      return "other";
  }
}

export type GroupSummary = { label: string; running: boolean; failed: boolean };

/**
 * The line over a group. One call reads as what it is ("Build the project"); several read as a
 * count ("Ran 3 commands", "Running 2 commands, reading 1 file").
 */
export function summarise(items: ToolItem[]): GroupSummary {
  const running = items.some(isRunning);
  const failed = items.some((item) => item.tool?.status === "failed");
  if (items.length === 1) return { label: callLabel(items[0]!), running, failed };
  const counts = new Map<string, number>();
  for (const item of items) counts.set(nounKey(item), (counts.get(nounKey(item)) ?? 0) + 1);
  const parts = nouns
    .filter((noun) => counts.has(noun.key))
    .map((noun) => {
      const count = counts.get(noun.key)!;
      return `${running ? noun.ing : noun.past} ${count} ${count === 1 ? noun.one : noun.many}`;
    });
  const label = parts.map((part, i) => (i === 0 ? part : part[0]!.toLowerCase() + part.slice(1)));
  return { label: label.join(", "), running, failed };
}

/** How long a call has run, or ran for, as "6s", "2m 5s" or "1h 3m". */
export function elapsed(tool: ChatToolCall, now: number): string {
  const seconds = Math.max(0, Math.round(((tool.finishedAt ?? now) - tool.startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** The tool's name for a card heading: "Bash" for a shell command, else what the agent called it. */
export function toolName(tool?: ChatToolCall): string {
  if (!tool) return "Tool";
  // Claude names its tools plainly (Bash, Read); another agent's raw names (exec_command) are not shown.
  if (tool.name && !tool.name.includes("_")) return tool.name;
  if (tool.kind === "execute") return "Bash";
  return tool.kind ? tool.kind[0]!.toUpperCase() + tool.kind.slice(1) : "Tool";
}

export type CommandToken = {
  text: string;
  type: "command" | "flag" | "string" | "operator" | "plain";
};

/**
 * Splits a shell command into pieces worth colouring: the program each part starts with, flags,
 * quoted strings and operators. It does not parse the shell; it only needs to look right.
 */
export function tokenizeCommand(command: string): CommandToken[] {
  const tokens: CommandToken[] = [];
  const pattern = /("(?:[^"\\]|\\.)*"|'[^']*')|(&&|\|\||[|;<>]|\d?>&?\d?)|(\s+)|([^\s"'|&;<>]+)/g;
  let atStart = true;
  for (const match of command.matchAll(pattern)) {
    const [text, string, operator, space, word] = match;
    if (space) tokens.push({ text, type: "plain" });
    else if (string) {
      tokens.push({ text, type: "string" });
      atStart = false;
    } else if (operator) {
      tokens.push({ text, type: "operator" });
      atStart = true;
    } else if (word) {
      const type = atStart ? "command" : word.startsWith("-") ? "flag" : "plain";
      tokens.push({ text, type });
      atStart = false;
    }
  }
  return tokens;
}

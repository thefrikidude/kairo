/**
 * Best-effort view of what a terminal is doing, inferred from its output: `working` while output
 * is flowing, `waiting` when it went quiet on an approval-style prompt, otherwise `idle`.
 */
export type TerminalActivity = "working" | "waiting" | "idle";

/** A live plain shell PTY belonging to a chat. */
export type WorkspaceTerminal = {
  id: string;
  workspaceId: string;
  directory: string;
  title: string;
  /** True once the user has chosen the title, so it replaces the numbered default. */
  named?: boolean;
  /** The N in "Terminal N": the lowest number not used by another unnamed shell in the chat. */
  number?: number;
  /** Command line of whatever runs in the foreground; unset at an idle prompt. */
  foreground?: string;
  pid: number;
  state: "running" | "exited";
  activity: TerminalActivity;
  columns: number;
  rows: number;
  exitCode?: number;
};

export type TerminalSnapshot = WorkspaceTerminal & { buffer: string; sequence: number };
export type TerminalData = { id: string; workspaceId: string; data: string; sequence: number };

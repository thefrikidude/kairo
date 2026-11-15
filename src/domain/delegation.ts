export type TaskStatus =
  "queued" | "running" | "waiting" | "completed" | "failed" | "cancelled" | "interrupted";

export const finishedStatuses: readonly TaskStatus[] = [
  "completed",
  "failed",
  "cancelled",
  "interrupted",
];

/** Work an orchestrator chat handed to a child chat. */
export type DelegatedTask = {
  id: string;
  parentChatId: string;
  childChatId: string;
  role?: string;
  title: string;
  status: TaskStatus;
  /** The caller's own key for this request, so a retried request finds the same task. */
  requestId?: string;
  /** The folder the child's agent works in. */
  workDirectory: string;
  /** The child's last reply, kept for whoever asks how it went. */
  summary?: string;
  createdAt: number;
  finishedAt?: number;
};

/** A delegated task as the parent chat shows it, with whatever the child is waiting on. */
export type ChatTask = {
  id: string;
  childChatId: string;
  title: string;
  role?: string;
  status: TaskStatus;
  summary?: string;
  /** A permission request from the child, answered with the same call as in the child's own chat. */
  pending?: { id: string; title: string; options: { id: string; name: string; kind: string }[] };
};

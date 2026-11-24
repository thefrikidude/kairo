/** File ownership is independent of the conversation and its native agent identity. */
export interface TaskWorkspace {
  id: string;
  repositoryPath: string;
  directory: string;
  kind: "folder" | "checkout" | "worktree";
  branch?: string;
  /** Commit used for workspace review; stays stable when its branch advances. */
  baseCommit?: string;
  managed: boolean;
  /**
   * Which machine's daemon owns this workspace; "local" is the computer running the app. Always
   * set on workspaces read from the store; optional so code that describes one need not know it.
   */
  hostId?: string;
  createdAt: number;
  removedAt?: number;
  name?: string;
  pinned?: boolean;
  archivedAt?: number;
  lastTab?: string;
  unavailable?: boolean;
  /** A chat on this computer, outside any project. */
  chat?: boolean;
  /** Set on a chat an orchestrator chat started to do part of its work. */
  parentChatId?: string;
}

export type WorkspaceSelection =
  | { kind: "folder" }
  | { kind: "existing"; directory: string }
  | { kind: "worktree"; branch: string; baseRef?: string };

export type GitWorktree = {
  directory: string;
  branch?: string;
  head: string;
  locked: boolean;
  prunable: boolean;
};

export type ProjectPreferences = {
  repositoryPath: string;
  baseRef?: string;
  setupScript: string;
  copyPaths: string[];
};
export type WorkspaceCreation = {
  project: string;
  name: string;
  selection: WorkspaceSelection;
  agentId?: string;
};
export type WorkspaceOperation = {
  id: string;
  repositoryPath: string;
  directory: string;
  name: string;
  branch?: string;
  baseCommit?: string;
  agentId?: string;
  /** Set when an orchestrator chat asked for this worktree for one of its tasks. */
  parentChatId?: string;
  workspaceId?: string;
  phase: "checkout" | "copy" | "setup" | "ready" | "failed" | "cancelled" | "interrupted";
  preferences: ProjectPreferences;
  copiedPaths: string[];
  output: string;
  error?: string;
  createdAt: number;
};
export type ProjectRefs = {
  refs: string[];
  defaultRef: string;
  git: boolean;
  /** Ignored top-level `.env*` files a new worktree would otherwise be missing. */
  envFiles: string[];
};

export type WorkspaceOperationSummary = Omit<
  WorkspaceOperation,
  "preferences" | "copiedPaths" | "output"
>;

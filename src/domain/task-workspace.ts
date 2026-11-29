/**
 * A chat: one conversation with its terminals, running in a folder. The type keeps its older
 * name; see docs/internals/projects-and-chats.md for why identifiers still say "workspace".
 */
export interface TaskWorkspace {
  id: string;
  /** The project the chat belongs to; undefined for a chat with no project. */
  projectPath?: string;
  /** Where its agent and terminals run. Several chats can share one folder. */
  directory: string;
  /** What `directory` is: a plain folder, a Git checkout, or a Git worktree. */
  kind: "folder" | "checkout" | "worktree";
  branch?: string;
  /** Commit used for review; stays stable when its branch advances. */
  baseCommit?: string;
  /** Kairo created this worktree for the chat, so deleting the chat removes it. */
  managed: boolean;
  /**
   * Which machine's daemon owns this chat; "local" is the computer running the app. Always set
   * on chats read from the store; optional so code that describes one need not know it.
   */
  hostId?: string;
  createdAt: number;
  removedAt?: number;
  name?: string;
  pinned?: boolean;
  archivedAt?: number;
  lastTab?: string;
  unavailable?: boolean;
  /** Set on a chat an orchestrator chat started to do part of its work. */
  parentChatId?: string;
}

/** Where a new chat goes, before it is stored. */
export type ChatPlacement = Pick<
  TaskWorkspace,
  | "projectPath"
  | "directory"
  | "kind"
  | "branch"
  | "baseCommit"
  | "managed"
  | "name"
  | "parentChatId"
>;

/** What Git reports about a folder: the repository it belongs to and what kind of checkout it is. */
export type FolderDescription = {
  /** The repository's primary checkout, or the folder itself when it is not in Git. */
  repositoryPath: string;
  directory: string;
  kind: TaskWorkspace["kind"];
  branch?: string;
  baseCommit?: string;
  managed: boolean;
};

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

export type ProjectScript = {
  id: string;
  name: string;
  command: string;
};

export type ProjectPreferences = {
  repositoryPath: string;
  baseRef?: string;
  setupScript: string;
  copyPaths: string[];
  /** Saved project commands the user can run in a chat's folder. */
  scripts?: ProjectScript[];
};

export type ChatLineageItem = {
  id: string;
  kind: "task" | "session" | "agent";
  title: string;
  role?: string;
  agentId?: string;
  status: "running" | "waiting" | "completed" | "failed" | "cancelled" | "interrupted" | "idle";
  chatId?: string;
  sessionId?: string;
  createdAt: number;
  finishedAt?: number;
};

export type WorkspaceDetails = {
  hostId: string;
  hostName: string;
  git: boolean;
  branch?: string;
  detached?: boolean;
  branches: string[];
  defaultBranch?: string;
  ahead: number;
  behind: number;
  hasUpstream: boolean;
  hasRemote: boolean;
  dirty: boolean;
  filesChanged: number;
  insertions: number;
  deletions: number;
  untrackedFiles: number;
  lineage: ChatLineageItem[];
};

export type GitCommitResult = {
  commit: string;
  branch?: string;
  summary: string;
};

export type GitPushResult = {
  branch: string;
  remote: string;
  output: string;
};

export type GitPrResult = {
  url: string;
  branch: string;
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

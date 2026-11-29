import type {
  TerminalAgentInfo,
  TerminalSession,
  NativeAgentSession,
  SessionStartMode,
} from "../../../domain/terminal-agent.js";
import type {
  ChatLineageItem,
  GitCommitResult,
  GitPrResult,
  GitPushResult,
  ProjectPreferences,
  ProjectScript,
  WorkspaceCreation,
  WorkspaceDetails,
  WorkspaceOperation,
  WorkspaceOperationSummary,
  ProjectRefs,
  TaskWorkspace,
  GitWorktree,
  WorkspaceSelection,
} from "../../../domain/task-workspace.js";
import type {
  ChatCommand,
  ChatConfigOption,
  ChatEvent,
  ChatLive,
  ChatThread,
  AgentStatus,
} from "../../../domain/chat.js";
import type { AgentUsage, UsageWindow } from "../../../domain/usage.js";
import type {
  WorkspaceTerminal,
  TerminalSnapshot,
  TerminalData,
} from "../../../domain/workspace-terminal.js";
import type {
  WorkspaceReview,
  ReviewScope,
} from "../../../infrastructure/tools/workspace-review.js";
import type {
  FileSnapshot,
  FileSearch,
  WorkspaceEntry,
} from "../../../infrastructure/tools/workspace-files.js";

export type { ChatCommand, ChatConfigOption, ChatEvent, ChatLive, ChatThread };
export type { ChatToolCall } from "../../../domain/chat.js";
export type { AgentState, AgentStatus } from "../../../domain/chat.js";
export type { ChatTask } from "../../../domain/delegation.js";
export type {
  TerminalAgentInfo,
  TerminalSession,
  NativeAgentSession,
  SessionStartMode,
  TaskWorkspace,
  GitWorktree,
  WorkspaceSelection,
  WorkspaceTerminal,
  TerminalSnapshot,
  TerminalData,
  WorkspaceReview,
  ReviewScope,
  FileSnapshot,
  FileSearch,
  WorkspaceEntry,
};
export type {
  ChatLineageItem,
  GitCommitResult,
  GitPrResult,
  GitPushResult,
  ProjectPreferences,
  ProjectScript,
  WorkspaceCreation,
  WorkspaceDetails,
  WorkspaceOperation,
  ProjectRefs,
};
export type TerminalDesktopBootstrap = {
  operations: WorkspaceOperationSummary[];
  agents: TerminalAgentInfo[];
  sessions: TerminalSession[];
  archivedSessions: TerminalSession[];
  /** Every chat, including archived and removed ones; the field keeps its older name. */
  workspaces: TaskWorkspace[];
  /** The projects the user added, oldest first. A chat's `projectPath` is one of these. */
  projects: string[];
  /** Where chats with no project get their private folders. */
  chatsRoot: string;
  terminals: WorkspaceTerminal[];
  activeSessionId?: string;
  activeWorkspaceId?: string;
  sessionErrors: Record<string, string>;
  sessionNotices: Record<string, string>;
  /** Whether chat agents are given Kairo's orchestration tools to delegate child tasks. */
  orchestratorEnabled: boolean;
};
export interface TerminalDesktopApi {
  setOrchestratorEnabled(enabled: boolean): Promise<TerminalDesktopBootstrap>;
  removeProject(path: string): Promise<TerminalDesktopBootstrap>;
  createChat(agentId?: string): Promise<TerminalDesktopBootstrap>;
  deleteWorkspace(id: string): Promise<TerminalDesktopBootstrap>;
  createWorkspace(input: WorkspaceCreation): Promise<TerminalDesktopBootstrap>;
  projectPreferences(project: string, input?: ProjectPreferences): Promise<ProjectPreferences>;
  projectRefs(project: string, refresh?: boolean): Promise<ProjectRefs>;
  refreshWorkspace(id: string): Promise<TerminalDesktopBootstrap>;
  renameWorkspace(id: string, name: string): Promise<TerminalDesktopBootstrap>;
  pinWorkspace(id: string, pinned: boolean): Promise<TerminalDesktopBootstrap>;
  archiveWorkspace(id: string): Promise<TerminalDesktopBootstrap>;
  restoreWorkspace(id: string): Promise<TerminalDesktopBootstrap>;
  rememberWorkspaceTab(id: string, tab: string): Promise<void>;
  cancelPreparation(id: string): Promise<TerminalDesktopBootstrap>;
  retryPreparation(id: string): Promise<TerminalDesktopBootstrap>;
  bootstrap(navigationOnly?: boolean): Promise<TerminalDesktopBootstrap>;
  archivedSessions(): Promise<TerminalSession[]>;
  preparation(id: string): Promise<WorkspaceOperation>;
  openWorkspace(): Promise<TerminalDesktopBootstrap | undefined>;
  pickWorkspace(): Promise<string | undefined>;
  selectWorkspace(id: string): Promise<TerminalDesktopBootstrap>;
  openSession(id: string): Promise<TerminalDesktopBootstrap>;
  /** Opens an agent terminal as a new tab of this chat. */
  newSession(agentId: string, chatId: string): Promise<TerminalDesktopBootstrap>;
  startSession(id: string, mode?: SessionStartMode): Promise<TerminalDesktopBootstrap>;
  stopSession(id: string): Promise<TerminalDesktopBootstrap>;
  setNativeSession(
    id: string,
    nativeSession: NativeAgentSession,
  ): Promise<TerminalDesktopBootstrap>;
  renameSession(id: string, title: string): Promise<TerminalDesktopBootstrap>;
  archiveSession(id: string): Promise<TerminalDesktopBootstrap>;
  restoreSession(id: string): Promise<TerminalDesktopBootstrap>;
  deleteSession(id: string): Promise<TerminalDesktopBootstrap>;
  deleteArchivedSessions(): Promise<TerminalDesktopBootstrap>;
  refreshAgents(): Promise<TerminalAgentInfo[]>;
  openAgentHomepage(agentId: string): Promise<void>;
  listWorktrees(project: string): Promise<GitWorktree[]>;
  removeWorktree(id: string): Promise<TerminalDesktopBootstrap>;
  listTerminals(workspaceId?: string): Promise<WorkspaceTerminal[]>;
  createTerminal(workspaceId: string, reuse?: boolean): Promise<WorkspaceTerminal>;
  attachTerminal(id: string): Promise<TerminalSnapshot>;
  detachTerminal(id: string): Promise<void>;
  acknowledgeTerminal(id: string, sequence: number): Promise<void>;
  writeTerminal(id: string, data: string): Promise<void>;
  resizeTerminal(id: string, columns: number, rows: number): Promise<void>;
  closeTerminal(id: string): Promise<void>;
  renameTerminal(id: string, title: string): Promise<WorkspaceTerminal>;
  chatThread(workspaceId: string): Promise<ChatThread>;
  /** What every chat with a conversation is doing, for the status popover. */
  chatOverview(): Promise<AgentStatus[]>;
  /** What each agent last reported about how much of its plan is used. */
  agentUsage(): Promise<AgentUsage[]>;
  /** Reads an agent's usage again now; the result arrives through `onUsageChanged`. */
  refreshAgentUsage(agentId: string): Promise<void>;
  /** The latest output of a command an agent left running in the background. */
  backgroundOutput(workspaceId: string, toolCallId: string): Promise<string>;
  /** Sends a message to the chat's agent; the reply arrives through `onChatChanged`. */
  sendChat(workspaceId: string, text: string, agentId?: string): Promise<void>;
  /** Starts the chat's agent ahead of the first message, so its settings (model) can be shown. */
  prepareChat(workspaceId: string, agentId?: string): Promise<void>;
  /** Changes one of the agent's settings, such as the model. */
  setChatConfig(workspaceId: string, configId: string, value: string): Promise<void>;
  /** Answers an agent's permission request; no option cancels it. */
  answerChat(workspaceId: string, requestId: string, optionId?: string): Promise<void>;
  /** Stops the agent's current reply. */
  cancelChat(workspaceId: string): Promise<void>;
  appendChat(
    workspaceId: string,
    events: Omit<ChatEvent, "id" | "createdAt">[],
    agentId?: string,
  ): Promise<ChatThread>;
  /** Moves threads saved by older versions out of the renderer's local storage. */
  importChats(threads: Record<string, ChatThread>): Promise<void>;
  onTerminalData(listener: (event: TerminalData) => void): () => void;
  onTerminalState(listener: (terminal: WorkspaceTerminal) => void): () => void;
  onTerminalClosed(listener: (event: { id: string; workspaceId: string }) => void): () => void;
  onRuntimeError(listener: (event: { error: string }) => void): () => void;
  onSessionsChanged(listener: () => void): () => void;
  /** Fires with a chat's workspace id when its history or live reply changed. */
  onChatChanged(listener: (workspaceId: string) => void): () => void;
  onUsageChanged(listener: () => void): () => void;
  /** A notification or the menu bar item asked to open this chat. */
  onOpenChat(listener: (workspaceId: string) => void): () => void;
  /** Page zoom is owned by the main process so menu shortcuts and the indicator agree. */
  /** Moves the window with the pointer while on; used when the page is zoomed, see main.tsx. */
  dragWindow(active: boolean): Promise<void>;
  /** A double-click on the top bar while it is not a native drag area. */
  titleBarDoubleClick(): Promise<void>;
  onZoom(listener: (event: { percent: number; announce: boolean }) => void): () => void;
  adjustZoom(delta: number): Promise<number>;
  /** Opens an http(s) link from terminal output in the user's browser. */
  openExternal(url: string): Promise<void>;
  resetZoom(): Promise<number>;
  directory(id: string, path?: string): Promise<WorkspaceEntry[]>;
  fileSnapshot(id: string, path: string): Promise<FileSnapshot>;
  searchFiles(id: string, query: string): Promise<FileSearch>;
  review(id: string, scope?: ReviewScope): Promise<WorkspaceReview>;
  diff(
    id: string,
    path: string,
    scope?: ReviewScope,
  ): Promise<{ diff: string; unavailable?: string }>;
  /** Opens a file or, when path is omitted, the chat's folder in Cursor (macOS only). */
  openInCursor(id: string, path?: string): Promise<void>;
  /** Live details about a chat's folder, Git state, diff stats, and agent lineage. */
  workspaceDetails(id: string): Promise<WorkspaceDetails>;
  /** Switches or creates a Git branch in a chat's folder, refusing if another chat there is working. */
  switchBranch(id: string, branch: string, create?: boolean): Promise<TerminalDesktopBootstrap>;
  /** Stages and commits changes in a chat's folder. */
  commitChanges(id: string, message: string): Promise<GitCommitResult>;
  /** Pushes the current branch to its remote (setting upstream when needed). */
  pushBranch(id: string): Promise<GitPushResult>;
  /** Pushes the current branch and creates a GitHub pull request via `gh`. */
  createPullRequest(
    id: string,
    input?: { title?: string; body?: string; draft?: boolean },
  ): Promise<GitPrResult>;
}

export type { AgentUsage, UsageWindow };

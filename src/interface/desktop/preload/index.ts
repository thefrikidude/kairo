import { contextBridge, ipcRenderer } from "electron";
import type { DesktopApi } from "../shared/api.js";

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  try {
    return await ipcRenderer.invoke(channel, ...args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ""));
  }
}

const api: DesktopApi = {
  createWorkspace: (input) => invoke("workspace:create", input),
  projectPreferences: (project, input) => invoke("workspace:preferences", project, input),
  projectRefs: (project, refresh) => invoke("workspace:refs", project, refresh),
  refreshWorkspace: (id) => invoke("workspace:refresh", id),
  renameWorkspace: (id, name) => invoke("workspace:rename", id, name),
  pinWorkspace: (id, pinned) => invoke("workspace:pin", id, pinned),
  archiveWorkspace: (id) => invoke("workspace:archive", id),
  restoreWorkspace: (id) => invoke("workspace:restore", id),
  rememberWorkspaceTab: (id, tab) => invoke("workspace:tab", id, tab),
  cancelPreparation: (id) => invoke("workspace:cancel", id),
  retryPreparation: (id) => invoke("workspace:retry", id),
  bootstrap: (navigationOnly) => invoke("desktop:bootstrap", navigationOnly),
  setOrchestratorEnabled: (enabled) => invoke("settings:orchestrator", enabled),
  archivedSessions: () => invoke("sessions:archived"),
  preparation: (id) => invoke("workspace:operation", id),
  openWorkspace: () => invoke("workspace:open"),
  removeProject: (path) => invoke("project:remove", path),
  createChat: (agentId) => invoke("chat:create", agentId),
  deleteWorkspace: (id) => invoke("workspace:delete", id),
  pickWorkspace: () => invoke("workspace:pick"),
  selectWorkspace: (id) => invoke("workspace:select", id),
  openSession: (id) => invoke("session:open", id),
  newSession: (agentId, chatId) => invoke("session:new", agentId, chatId),
  startSession: (id, mode) => invoke("session:start", id, mode),
  stopSession: (id) => invoke("session:stop", id),
  setNativeSession: (id, nativeSession) => invoke("session:native", id, nativeSession),
  renameSession: (id, title) => invoke("session:rename", id, title),
  archiveSession: (id) => invoke("session:archive", id),
  restoreSession: (id) => invoke("session:restore", id),
  deleteSession: (id) => invoke("session:delete", id),
  deleteArchivedSessions: () => invoke("sessions:delete-archived"),
  refreshAgents: () => invoke("agents:refresh"),
  openAgentHomepage: (agentId) => invoke("agents:homepage", agentId),
  listWorktrees: (project) => invoke("worktrees:list", project),
  removeWorktree: (id) => invoke("worktrees:remove", id),
  listTerminals: (workspaceId) => invoke("terminal:list", workspaceId),
  createTerminal: (workspaceId, reuse) => invoke("terminal:create", workspaceId, reuse),
  attachTerminal: (id) => invoke("terminal:attach", id),
  detachTerminal: (id) => invoke("terminal:detach", id),
  acknowledgeTerminal: (id, sequence) => invoke("terminal:ack", id, sequence),
  writeTerminal: (id, data) => invoke("terminal:write", id, data),
  resizeTerminal: (id, columns, rows) => invoke("terminal:resize", id, columns, rows),
  closeTerminal: (id) => invoke("terminal:close", id),
  renameTerminal: (id, title) => invoke("terminal:rename", id, title),
  chatThread: (workspaceId) => invoke("chat:thread", workspaceId),
  appendChat: (workspaceId, events, agentId) => invoke("chat:append", workspaceId, events, agentId),
  chatOverview: () => invoke("chat:overview"),
  agentUsage: () => invoke("usage:get"),
  refreshAgentUsage: (agentId) => invoke("usage:refresh", agentId),
  backgroundOutput: (workspaceId, toolCallId) =>
    invoke("chat:background-output", workspaceId, toolCallId),
  sendChat: (workspaceId, text, agentId) => invoke("chat:send", workspaceId, text, agentId),
  prepareChat: (workspaceId, agentId) => invoke("chat:prepare", workspaceId, agentId),
  setChatConfig: (workspaceId, configId, value) =>
    invoke("chat:config", workspaceId, configId, value),
  answerChat: (workspaceId, requestId, optionId) =>
    invoke("chat:answer", workspaceId, requestId, optionId),
  cancelChat: (workspaceId) => invoke("chat:cancel", workspaceId),
  importChats: (threads) => invoke("chat:import", threads),
  directory: (id, path) => invoke("workspace:directory", id, path),
  fileSnapshot: (id, path) => invoke("workspace:snapshot", id, path),
  searchFiles: (id, query) => invoke("workspace:search", id, query),
  review: (id, scope) => invoke("workspace:review", id, scope),
  diff: (id, path, scope) => invoke("workspace:diff", id, path, scope),
  openInCursor: (id, path) => invoke("workspace:open-cursor", id, path),
  workspaceDetails: (id) => invoke("workspace:details", id),
  switchBranch: (id, branch, create) => invoke("workspace:switch-branch", id, branch, create),
  commitChanges: (id, message) => invoke("workspace:commit", id, message),
  pushBranch: (id) => invoke("workspace:push", id),
  createPullRequest: (id, input) => invoke("workspace:create-pr", id, input),
  onTerminalData: (listener) => subscribe("terminal:data", listener),
  onTerminalState: (listener) => subscribe("terminal:state", listener),
  onTerminalClosed: (listener) => subscribe("terminal:closed", listener),
  onRuntimeError: (listener) => subscribe("runtime:error", listener),
  onSessionsChanged: (listener) => subscribe("sessions:changed", listener),
  onChatChanged: (listener) => subscribe("chat:changed", listener),
  onUsageChanged: (listener) => subscribe("usage:changed", listener),
  onOpenChat: (listener) => subscribe("attention:open", listener),
  dragWindow: (active) => ipcRenderer.invoke("window:drag", active),
  titleBarDoubleClick: () => ipcRenderer.invoke("window:double-click"),
  onZoom: (listener) => subscribe("zoom:changed", listener),
  adjustZoom: (delta) => ipcRenderer.invoke("zoom:adjust", delta),
  resetZoom: () => ipcRenderer.invoke("zoom:reset"),
  openExternal: (url) => ipcRenderer.invoke("app:open-external", url),
};

function subscribe<T>(channel: string, listener: (value: T) => void): () => void {
  const wrapped = (_event: Electron.IpcRendererEvent, value: T) => listener(value);
  ipcRenderer.on(channel, wrapped);
  return () => ipcRenderer.removeListener(channel, wrapped);
}

contextBridge.exposeInMainWorld("kairo", api);

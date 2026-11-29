import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ChatEvent,
  ChatThread,
  DesktopBootstrap,
  ProjectScript,
  TaskWorkspace,
  ReviewScope,
  WorkspaceReview,
  WorkspaceTerminal,
} from "../../shared/api.js";
import { Icon, KairoLogo } from "./chrome.js";
import { Button } from "./components/ui/button.js";
import {
  closeLeaf,
  leaf,
  leafForWorkspace,
  leaves,
  openBeside,
  prune,
  setPaneWorkspace,
  type Leaf,
  type PaneNode,
} from "./pane-layout.js";
import { usePaneSlots, type Rect } from "./pane-slots.js";
import { SplitLayout } from "./split-layout.js";
import { SecondaryPane } from "./secondary-pane.js";
import { DropZones, type DropZone } from "./drop-zones.js";
import { FolderGit2, GitBranch, Loader2, Pin, SquareDashed, X } from "lucide-react";
import { ZoomIndicator } from "./zoom-indicator.js";
import { WindowControls } from "./window-controls.js";
import { detectAgent } from "./agent-detect.js";
import { TerminalPanel } from "./terminal-panel.js";
import { shellLabels } from "./terminal-label.js";
import { TopbarActions } from "./topbar-actions.js";
import { AgentIcon } from "./agent-icon.js";
import { AgentStatusMenu, useAgentStatus } from "./agent-status.js";
import { Ago, Elapsed } from "./time-label.js";

const noWorkspaces: TaskWorkspace[] = [];
const noTerminals: DesktopBootstrap["terminals"] = [];
import { WorkspaceTitle } from "./workspace-title.js";
import { TerminalTabs } from "./terminal-tabs.js";
import { activityClass, activityLabel } from "./activity.js";
import { monogramTone, projectMonogram, Sidebar } from "./sidebar.js";
import { SettingsDialog } from "./settings-screen.js";
import { AgentPicker, ConfirmDialog, NewSessionDialog, RenameDialog } from "./session-dialogs.js";
import { HomeScreen, seedThread } from "./home-screen.js";
import { NewSession, type StartOptions } from "./new-session.js";
import { WorkspaceDialog, ProjectSettings } from "./workspace-dialog.js";
import { WorkspacePalette, type PaletteCommand } from "./workspace-palette.js";
import { ContextMenu, type ContextAction, type ContextMenuState } from "./context-menu.js";
const AgentTerminals = lazy(() => import("./agent-terminals.js"));
const FileBrowser = lazy(() => import("./file-browser.js"));
const ReviewPanel = lazy(() => import("./review-panel.js"));
const BackgroundPanel = lazy(() => import("./background-panel.js"));
import type { ThemeChoice } from "./settings-screen.js";
import { recentProjects } from "./sidebar-model.js";
import { NewChatDialog } from "./new-chat-dialog.js";
import { ChatDetailsPanel } from "./chat-details-panel.js";
const name = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const storedNumber = (key: string, fallback: number, min: number, max: number) => {
  const value = Number(localStorage.getItem(key));
  return Number.isFinite(value) && value >= min && value <= max ? value : fallback;
};

export function DesktopApp(): React.JSX.Element {
  const [state, setState] = useState<DesktopBootstrap>();
  const [archived, setArchived] = useState<DesktopBootstrap["archivedSessions"]>([]);
  const [preparationOutput, setPreparationOutput] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [themeChoice, setThemeChoice] = useState<ThemeChoice>(() => {
    const saved = localStorage.getItem("kairo-theme");
    return saved === "light" || saved === "system" ? saved : "dark";
  });
  const [systemDark, setSystemDark] = useState(
    () => window.matchMedia("(prefers-color-scheme: dark)").matches,
  );
  const theme = themeChoice === "system" ? (systemDark ? "dark" : "light") : themeChoice;
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    storedNumber("kairo-sidebar-width", 224, 176, 420),
  );
  const [contextWidth, setContextWidth] = useState(() =>
    storedNumber("kairo-context-width", 420, 180, 1000),
  );
  const [resizing, setResizing] = useState<"sidebar" | "context">();
  const [contextOpen, setContextOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(
    () => localStorage.getItem("kairo-details-open") === "1",
  );
  const [contextTab, setContextTab] = useState<"files" | "changes" | "terminal" | "background">(
    "changes",
  );
  // Which shell each workspace's Terminal tab shows.
  const [panelChoice, setPanelChoice] = useState<Record<string, string>>({});
  const [creatingShell, setCreatingShell] = useState(false);
  const [settings, setSettings] = useState(false);
  const [workspaceDialog, setWorkspaceDialog] = useState<string>();
  /** Open while the user chooses where a new chat runs. */
  const [newChatChoice, setNewChatChoice] = useState<{ current?: string; error?: string }>();
  const [projectSettings, setProjectSettings] = useState<string>();
  const [palette, setPalette] = useState<"jump" | "file">();
  const [operationId, setOperationId] = useState<string>();
  const [overview, setOverview] = useState<WorkspaceReview>();
  const [reviewError, setReviewError] = useState("");
  const [scope, setScope] = useState<ReviewScope>("task");
  const [revision, setRevision] = useState(0);
  const [target, setTarget] = useState<{ path: string; nonce: number; workspaceId: string }>();
  const [newOpen, setNewOpen] = useState(false);
  const [agentId, setAgentId] = useState(localStorage.getItem("kairo-last-agent") ?? "codex");
  const [agentQuery, setAgentQuery] = useState("");
  const [showAllAgents, setShowAllAgents] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [rename, setRename] = useState<{
    id: string;
    title: string;
    workspace?: boolean;
    terminal?: boolean;
  }>();
  const [rowMenu, setRowMenu] = useState<ContextMenuState>();
  // The start screen where a session's location and first message are chosen.
  const [starting, setStarting] = useState(false);
  const pendingSeed = useRef<
    { operationId: string; agentId: string; text: string; agentName?: string } | undefined
  >(undefined);
  const [layout, setLayout] = useState<PaneNode>();
  const [dragging, setDragging] = useState<string>();
  const [paneTabs, setPaneTabs] = useState<Record<string, string>>({});
  const { area: paneArea, rects, register } = usePaneSlots();
  const blankLeaf = useMemo(() => leaf(""), []);
  const closeRowMenu = useCallback(() => setRowMenu(undefined), []);
  const [confirm, setConfirm] = useState<{
    title: string;
    description: string;
    action: () => Promise<unknown>;
  }>();
  const stateRef = useRef(state);
  stateRef.current = state;
  const selectionVersion = useRef(0);
  const current = state?.sessions.find((session) => session.id === state.activeSessionId);
  const workspace = state?.workspaces.find(
    (item) => item.id === (current?.workspaceId ?? state.activeWorkspaceId),
  );
  const accessId = current?.id ?? workspace?.id;
  const currentTerminal = current
    ? state?.terminals.find((terminal) => terminal.sessionId === current.id)
    : undefined;
  const activeTerminalId = currentTerminal?.id;
  const projectTabs = state?.terminals.filter((t) => t.workspaceId === workspace?.id) ?? [];
  const showBackground = () => {
    setContextTab("background");
    setContextOpen(true);
  };
  // What every agent is doing, for the status pill and popover in the top bar.
  const agentStatus = useAgentStatus(
    state?.workspaces ?? noWorkspaces,
    state?.terminals ?? noTerminals,
  );
  const backgroundRunning = agentStatus.some(
    (item) =>
      item.source === "chat" &&
      item.id === workspace?.id &&
      !!item.detail?.startsWith("Running in the background"),
  );
  // Plain shells live in the right panel's Terminal tab, so the top bar only has tabs for agents.
  const agentTabs = projectTabs.filter((t) => t.sessionId);
  // Agents running in one checkout share its files, so their edits can collide.
  const runningAgents = projectTabs.filter((t) => t.sessionId && t.state === "running").length;
  const stoppedSessions =
    state?.sessions.filter(
      (s) => s.workspaceId === workspace?.id && !projectTabs.some((t) => t.sessionId === s.id),
    ) ?? [];
  const operation =
    state?.operations.find((op) => op.id === operationId) ??
    state?.operations.find(
      (op) =>
        !!op.workspaceId && op.workspaceId === workspace?.id && (op.phase !== "ready" || op.error),
    );
  // A workspace with nothing running shows the Kairo chat view instead of a bare start prompt.
  const kairoView =
    !activeTerminalId &&
    !operationId &&
    !operation &&
    !!workspace &&
    !workspace.archivedAt &&
    !workspace.unavailable &&
    !current;
  useEffect(() => {
    if (!settings) return;
    let disposed = false;
    void window.kairo
      .archivedSessions()
      .then((value) => {
        if (!disposed) setArchived(value);
      })
      .catch((cause) => {
        if (!disposed) setError(message(cause));
      });
    return () => {
      disposed = true;
    };
  }, [settings, state]);
  const previousPreparationId = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (previousPreparationId.current !== operation?.id) setPreparationOutput("");
    previousPreparationId.current = operation?.id;
    if (!operation) return;
    let disposed = false;
    void window.kairo
      .preparation(operation.id)
      .then((value) => {
        if (!disposed) setPreparationOutput(value.output);
      })
      .catch((cause) => {
        if (!disposed) setError(message(cause));
      });
    return () => {
      disposed = true;
    };
  }, [operation]);
  useEffect(() => {
    if (!workspace?.id) return;
    const refresh = () =>
      void window.kairo
        .refreshWorkspace(workspace.id)
        .then(apply)
        .catch((cause) => setError(message(cause)));
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [workspace?.id]);
  const newShell = async (id = workspace?.id) => {
    if (!id || creatingShell) return;
    setCreatingShell(true);
    setError("");
    try {
      const terminal = await window.kairo.createTerminal(id);
      setState((all) =>
        all
          ? { ...all, terminals: [...all.terminals.filter((t) => t.id !== terminal.id), terminal] }
          : all,
      );
      setPanelChoice((all) => ({ ...all, [terminal.workspaceId]: terminal.id }));
      setContextTab("terminal");
      setContextOpen(true);
      setSettings(false);
    } catch (error) {
      setError(message(error));
    } finally {
      setCreatingShell(false);
    }
  };
  /** Runs a saved project script in a fresh terminal inside the active chat's folder. */
  const runProjectScript = async (script: ProjectScript) => {
    if (!workspace?.id) return;
    const created = await window.kairo.createTerminal(workspace.id);
    const terminal = await window.kairo.renameTerminal(created.id, script.name);
    setState((all) =>
      all
        ? { ...all, terminals: [...all.terminals.filter((t) => t.id !== terminal.id), terminal] }
        : all,
    );
    setPanelChoice((all) => ({ ...all, [terminal.workspaceId]: terminal.id }));
    setContextTab("terminal");
    setContextOpen(true);
    setSettings(false);
    await window.kairo.writeTerminal(terminal.id, `${script.command}\n`);
  };
  const apply = useCallback((value: DesktopBootstrap) => setState(value), []);
  // Earlier versions kept each chat's history in local storage; move it into Kairo's database once.
  useEffect(() => {
    const threads: Record<string, ChatThread> = {};
    const keys: string[] = [];
    try {
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        if (!key?.startsWith("kairo.chat:")) continue;
        keys.push(key);
        const value = JSON.parse(localStorage.getItem(key) ?? "null") as {
          agentId?: string;
          messages?: { role: ChatEvent["kind"]; text: string; agentId?: string }[];
        } | null;
        if (value && Array.isArray(value.messages))
          threads[key.slice("kairo.chat:".length)] = {
            agentId: value.agentId,
            events: value.messages.map((message, position) => ({
              id: String(position),
              kind: message.role,
              text: message.text,
              agentId: message.agentId,
              createdAt: 0,
            })),
          };
      }
    } catch {
      return;
    }
    if (!keys.length) return;
    void window.kairo
      .importChats(threads)
      .then(() => {
        for (const key of keys) localStorage.removeItem(key);
      })
      .catch(() => {});
  }, []);
  const onError = useCallback((value: string) => setError(value), []);
  const groups = useMemo(() => {
    const map = new Map<string, TaskWorkspace[]>();
    for (const path of state?.projects ?? []) map.set(path, []);
    for (const item of state?.workspaces ?? []) {
      if (item.removedAt || item.archivedAt || !item.projectPath) continue;
      map.set(item.projectPath, [...(map.get(item.projectPath) ?? []), item]);
    }
    for (const op of state?.operations ?? [])
      if (!op.workspaceId && op.phase !== "ready") {
        if (!map.has(op.repositoryPath)) map.set(op.repositoryPath, []);
      }
    return [...map].map(([path, workspaces]) => ({ path, workspaces }));
  }, [state?.workspaces, state?.operations, state?.projects]);
  const chats = useMemo(
    () =>
      (state?.workspaces ?? []).filter(
        (item) => !item.projectPath && !item.removedAt && !item.archivedAt,
      ),
    [state?.workspaces],
  );
  const archivedChats = useMemo(
    () => (state?.workspaces ?? []).filter((item) => item.archivedAt && !item.removedAt),
    [state?.workspaces],
  );
  const [settingsTab, setSettingsTab] = useState("general");
  const newChat = () => void action(() => window.kairo.createChat());
  const action = useCallback(
    async (operation: () => Promise<DesktopBootstrap | undefined>) => {
      setPending(true);
      setError("");
      try {
        const value = await operation();
        if (value) apply(value);
      } catch (cause) {
        setError(message(cause));
        // Failed launches still retain the session and any newly created worktree.
        await window.kairo
          .bootstrap(true)
          .then(apply)
          .catch(() => {});
      } finally {
        setPending(false);
      }
    },
    [apply],
  );
  useEffect(() => {
    let disposed = false;
    const offState = window.kairo.onTerminalState((terminal) =>
      setState((all) =>
        all
          ? {
              ...all,
              terminals: all.terminals.some((item) => item.id === terminal.id)
                ? all.terminals.map((item) => (item.id === terminal.id ? terminal : item))
                : [...all.terminals, terminal],
            }
          : all,
      ),
    );
    const offClose = window.kairo.onTerminalClosed(({ id }) =>
      setState((all) =>
        all ? { ...all, terminals: all.terminals.filter((item) => item.id !== id) } : all,
      ),
    );
    const offError = window.kairo.onRuntimeError(({ error }) => setError(error));
    let refreshing = false;
    let refreshAgain = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      timer = undefined;
      if (disposed) return;
      if (refreshing) {
        refreshAgain = true;
        return;
      }
      refreshing = true;
      try {
        const value = await window.kairo.bootstrap(true);
        if (!disposed) apply(value);
      } catch (cause) {
        if (!disposed) setError(message(cause));
      } finally {
        refreshing = false;
        if (refreshAgain && !disposed) {
          refreshAgain = false;
          timer = setTimeout(refresh, 30);
        }
      }
    };
    const offSessions = window.kairo.onSessionsChanged(() => {
      if (!timer) timer = setTimeout(refresh, 30);
    });
    void refresh();
    return () => {
      disposed = true;
      clearTimeout(timer);
      offState();
      offClose();
      offError();
      offSessions();
    };
  }, [apply]);
  // Opening Kairo lands on a chat: the one open last time, else the newest, else a fresh one.
  const landed = useRef(false);
  useEffect(() => {
    if (!state || landed.current) return;
    landed.current = true;
    const open = (item: TaskWorkspace) => !item.removedAt && !item.archivedAt && !item.unavailable;
    if (state.workspaces.some((item) => item.id === state.activeWorkspaceId && open(item))) return;
    const newest = state.workspaces.find((item) => open(item) && !item.parentChatId);
    void action(async () =>
      newest ? window.kairo.selectWorkspace(newest.id) : window.kairo.createChat(),
    );
  }, [state, action]);
  useEffect(() => {
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const update = () => setSystemDark(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("kairo-theme", themeChoice);
  }, [theme, themeChoice]);
  useEffect(() => {
    localStorage.setItem("kairo-sidebar-width", String(sidebarWidth));
  }, [sidebarWidth]);
  useEffect(() => {
    localStorage.setItem("kairo-context-width", String(contextWidth));
  }, [contextWidth]);
  useEffect(() => {
    localStorage.setItem("kairo-details-open", detailsOpen ? "1" : "0");
  }, [detailsOpen]);
  const migratedPins = useRef(false);
  useEffect(() => {
    if (!state || migratedPins.current) return;
    migratedPins.current = true;
    void (async () => {
      let ids: string[] = [];
      try {
        ids = JSON.parse(localStorage.getItem("kairo-pinned-sessions") ?? "[]");
      } catch {}
      if (!Array.isArray(ids)) return;
      for (const workspaceId of new Set(
        state.sessions
          .filter((session) => ids.includes(session.id))
          .map((session) => session.workspaceId),
      ))
        await window.kairo.pinWorkspace(workspaceId, true);
      localStorage.removeItem("kairo-pinned-sessions");
      if (ids.length) apply(await window.kairo.bootstrap(true));
    })().catch((cause) => setError(message(cause)));
  }, [state, apply]);
  const refreshAgents = useCallback(async () => {
    setDetecting(true);
    try {
      const agents = await window.kairo.refreshAgents();
      setState((all) => (all ? { ...all, agents } : all));
      setAgentId((id) =>
        agents.some((agent) => agent.id === id && agent.installed)
          ? id
          : (agents.find((agent) => agent.installed)?.id ?? id),
      );
    } catch (cause) {
      setError(message(cause));
    } finally {
      setDetecting(false);
    }
  }, []);
  const beginSession = useCallback(() => {
    setAgentQuery("");
    setShowAllAgents(false);
    setError("");
    setNewOpen(true);
    void refreshAgents();
  }, [refreshAgents]);
  useEffect(() => {
    if (!newOpen) return;
    const refresh = () => void refreshAgents();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [newOpen, refreshAgents]);
  useEffect(() => {
    if (!contextOpen || !accessId || workspace?.removedAt || settings) return;
    let disposed = false,
      fetching = false;
    setOverview(undefined);
    setReviewError("");
    const refresh = async () => {
      if (fetching || document.hidden) return;
      fetching = true;
      try {
        const value = await window.kairo.review(accessId, scope);
        if (!disposed) {
          setOverview(value);
          setReviewError("");
          setRevision((value) => value + 1);
        }
      } catch (cause) {
        if (!disposed) setReviewError(message(cause));
      } finally {
        fetching = false;
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 2500);
    const visible = () => {
      if (!document.hidden) void refresh();
    };
    document.addEventListener("visibilitychange", visible);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [accessId, contextOpen, scope, workspace?.removedAt, settings]);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (document.querySelector("dialog[open], [role=dialog][data-state=open]")) return;
      const modifier = navigator.userAgent.includes("Mac") ? event.metaKey : event.ctrlKey;
      if (modifier && ["j", "p"].includes(event.key.toLowerCase())) {
        event.preventDefault();
        setPalette(event.key.toLowerCase() === "j" ? "jump" : "file");
      } else if (modifier && event.code === "Backquote") {
        event.preventDefault();
        toggleTerminal();
      } else if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        ["e", "d", "b", "n"].includes(event.key.toLowerCase())
      ) {
        event.preventDefault();
        const key = event.key.toLowerCase();
        if (key === "b") setSidebarOpen((value) => !value);
        else if (key === "n") setNewChatChoice({ current: workspace?.projectPath });
        else {
          setContextTab(key === "e" ? "files" : "changes");
          setContextOpen(true);
        }
      } else if (
        event.key === "Escape" &&
        !(event.target instanceof Element && event.target.closest(".terminal-view"))
      ) {
        if (settings) setSettings(false);
        else if (starting) setStarting(false);
        else if (contextOpen) setContextOpen(false);
      }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [
    beginSession,
    settings,
    starting,
    contextOpen,
    contextTab,
    workspace?.id,
    creatingShell,
    state?.terminals,
  ]);
  const create = async () => {
    setPending(true);
    setError("");
    try {
      if (!workspace) throw new Error("Select a chat first.");
      apply(await window.kairo.newSession(agentId, workspace.id));
      localStorage.setItem("kairo-last-agent", agentId);
      setNewOpen(false);
    } catch (cause) {
      setError(message(cause));
      await window.kairo
        .bootstrap(true)
        .then(apply)
        .catch(() => {});
    } finally {
      setPending(false);
    }
  };
  const resizeHandle = (kind: "sidebar" | "context") => {
    const value = kind === "sidebar" ? sidebarWidth : contextWidth;
    const update = (value: number) =>
      kind === "sidebar"
        ? setSidebarWidth(Math.max(176, Math.min(420, value)))
        : setContextWidth(Math.max(180, Math.min(1000, value)));
    return (
      <div
        className={`${kind === "sidebar" ? "sidebar-resize-handle" : "context-resize-handle"} ${resizing === kind ? "active" : ""}`}
        role="separator"
        tabIndex={0}
        aria-label={`Resize ${kind === "sidebar" ? "sidebar" : "side panel"}`}
        aria-orientation="vertical"
        aria-valuemin={kind === "sidebar" ? 176 : 180}
        aria-valuemax={kind === "sidebar" ? 420 : 1000}
        aria-valuenow={value}
        onKeyDown={(event) => {
          if (["ArrowLeft", "ArrowRight"].includes(event.key)) {
            event.preventDefault();
            update(value + (event.key === "ArrowRight" ? 16 : -16) * (kind === "sidebar" ? 1 : -1));
          }
        }}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          const node = event.currentTarget,
            start = event.clientX;
          node.setPointerCapture(event.pointerId);
          setResizing(kind);
          const move = (next: PointerEvent) =>
            update(value + (next.clientX - start) * (kind === "sidebar" ? 1 : -1));
          const end = () => {
            setResizing(undefined);
            node.removeEventListener("pointermove", move);
            node.removeEventListener("pointerup", end);
            node.removeEventListener("pointercancel", end);
          };
          node.addEventListener("pointermove", move);
          node.addEventListener("pointerup", end);
          node.addEventListener("pointercancel", end);
        }}
      />
    );
  };
  const chooseWorkspace = async (id: string, tab?: string) => {
    selectionVersion.current++;
    setOperationId(undefined);
    setSettings(false);
    setStarting(false);
    if (tab?.startsWith("terminal:")) {
      setPanelChoice((all) => ({ ...all, [id]: tab.slice(9) }));
      setContextTab("terminal");
      setContextOpen(true);
    }
    await action(async () => {
      const value = await window.kairo.selectWorkspace(id);
      if (tab?.startsWith("session:")) return window.kairo.openSession(tab.slice(8));
      if (tab?.startsWith("terminal:")) await window.kairo.rememberWorkspaceTab(id, tab);
      return tab ? window.kairo.bootstrap(true) : value;
    });
  };
  // A notification or the menu bar item asked for a chat; the latest function is always used.
  const openFromOutside = useRef(chooseWorkspace);
  openFromOutside.current = chooseWorkspace;
  useEffect(() => window.kairo.onOpenChat((id) => void openFromOutside.current(id)), []);
  /** Creates the chat chosen in the New chat dialog and shows it. */
  const openNewChat = async (path?: string, worktree = false) => {
    setPending(true);
    try {
      let value: DesktopBootstrap;
      if (!path) value = await window.kairo.createChat();
      else {
        const refs = worktree ? await window.kairo.projectRefs(path) : undefined;
        if (refs && !refs.git)
          throw new Error("This folder is not a Git project, so it cannot have a worktree.");
        value = await window.kairo.createWorkspace({
          project: path,
          name: "New chat",
          selection: refs
            ? { kind: "worktree", branch: "", baseRef: refs.defaultRef }
            : { kind: "folder" },
        });
      }
      // A worktree is prepared in the background; its progress is shown until the chat is ready.
      const operationStarted = value.operations.find(
        (item) => !state?.operations.some((old) => old.id === item.id),
      );
      selectionVersion.current++;
      setSettings(false);
      setStarting(false);
      setOperationId(operationStarted?.id);
      apply(value);
      setNewChatChoice(undefined);
    } catch (cause) {
      setNewChatChoice((choice) => choice && { ...choice, error: message(cause) });
    } finally {
      setPending(false);
    }
  };
  /** Creates the chat or workspace chosen on the start screen and opens it with the first message. */
  const startConversation = async (options: StartOptions) => {
    const agentName = state?.agents.find((agent) => agent.id === options.agentId)?.name;
    setPending(true);
    setError("");
    try {
      if (!options.project) {
        const value = await window.kairo.createChat();
        if (value.activeWorkspaceId)
          await seedThread(value.activeWorkspaceId, options.agentId, options.text, agentName);
        apply(value);
      } else {
        const known = state?.operations.map((op) => op.id) ?? [];
        const value = await window.kairo.createWorkspace({
          project: options.project,
          name: options.text.split(/\s+/).slice(0, 6).join(" ").slice(0, 60),
          selection:
            options.mode === "worktree"
              ? { kind: "worktree", branch: "", baseRef: options.baseRef }
              : { kind: "folder" },
        });
        const op = value.operations.find((item) => !known.includes(item.id));
        apply(value);
        if (op) {
          // A worktree is prepared in the background; its first message is saved once it is ready.
          setOperationId(op.id);
          pendingSeed.current = {
            operationId: op.id,
            agentId: options.agentId,
            text: options.text,
            agentName,
          };
        } else if (value.activeWorkspaceId)
          await seedThread(value.activeWorkspaceId, options.agentId, options.text, agentName);
      }
      setStarting(false);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setPending(false);
    }
  };
  // Once a new workspace finishes preparing there is nothing left to confirm, so open it directly.
  const readyWorkspaceId =
    operation?.id === operationId && operation?.phase === "ready" && !operation?.error
      ? operation?.workspaceId
      : undefined;
  useEffect(() => {
    if (!readyWorkspaceId) return;
    const seed = pendingSeed.current;
    pendingSeed.current = seed && seed.operationId === operationId ? undefined : seed;
    void (async () => {
      if (seed && seed.operationId === operationId)
        await seedThread(readyWorkspaceId, seed.agentId, seed.text, seed.agentName);
      await chooseWorkspace(readyWorkspaceId);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readyWorkspaceId]);
  const menuHandlers = (label: string, actions: ContextAction[]) => ({
    onContextMenu: (event: React.MouseEvent<HTMLElement>) => {
      event.preventDefault();
      event.stopPropagation();
      const trigger = event.currentTarget.matches("button")
        ? event.currentTarget
        : (event.currentTarget.querySelector<HTMLElement>("button") ?? event.currentTarget);
      setRowMenu({ x: event.clientX, y: event.clientY, trigger, label, actions });
    },
    onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => {
      if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
      event.preventDefault();
      event.stopPropagation();
      const trigger = event.target as HTMLElement;
      const bounds = trigger.getBoundingClientRect();
      setRowMenu({ x: bounds.left, y: bounds.bottom, trigger, label, actions });
    },
  });
  // Work that finished or failed while the workspace was not open stays marked until it is opened.
  const [unseen, setUnseen] = useState<Record<string, "done" | "error">>({});
  const seenTerminals = useRef(new Map<string, string>());
  useEffect(() => {
    const previous = seenTerminals.current;
    const next = new Map<string, string>();
    const marks: Record<string, "done" | "error"> = {};
    for (const t of state?.terminals ?? []) {
      const now = t.state === "exited" ? "exited" : t.activity;
      next.set(t.id, now);
      const before = previous.get(t.id);
      if (!before || before === now || t.workspaceId === workspace?.id) continue;
      if (now === "exited") marks[t.workspaceId] = t.exitCode ? "error" : "done";
      else if (before === "working" && now === "idle") marks[t.workspaceId] ??= "done";
    }
    seenTerminals.current = next;
    setUnseen((all) => {
      const merged = { ...all };
      for (const [id, mark] of Object.entries(marks)) if (merged[id] !== "error") merged[id] = mark;
      if (workspace?.id && merged[workspace.id]) delete merged[workspace.id];
      return Object.keys(merged).length === Object.keys(all).length &&
        Object.entries(merged).every(([id, mark]) => all[id] === mark)
        ? all
        : merged;
    });
  }, [state?.terminals, workspace?.id]);
  const workspaceActivity = (id: string): keyof typeof activityLabel => {
    const open = state?.terminals.filter((t) => t.workspaceId === id && t.state === "running");
    if (open?.some((t) => t.activity === "waiting")) return "waiting";
    if (open?.some((t) => t.activity === "working")) return "working";
    if (unseen[id]) return unseen[id];
    return open?.length ? "idle" : "none";
  };
  const projectActions = (path: string): ContextAction[] => [
    { label: "New chat", disabled: pending, run: () => setWorkspaceDialog(path) },
    {
      label: "Delete project",
      disabled: pending,
      run: () => {
        const count =
          state?.workspaces.filter(
            (item) => item.projectPath === path && !item.removedAt && !item.archivedAt,
          ).length ?? 0;
        setConfirm({
          title: "Delete project?",
          description: count
            ? `Delete ${name(path)} and its ${count} ${count === 1 ? "chat" : "chats"}. Terminals close and worktree folders are removed, and Git refuses while a worktree has uncommitted files or unmerged commits. The project folder stays on disk.`
            : `Remove ${name(path)} from Kairo. Its folder stays on disk.`,
          action: () => window.kairo.removeProject(path).then(apply),
        });
      },
    },
  ];
  const deleteWorkspace = (item: TaskWorkspace) =>
    setConfirm({
      title: "Delete chat?",
      description: !item.projectPath
        ? "Close its terminals and delete this chat with its private folder. This cannot be undone."
        : item.managed
          ? "Close its terminals, delete this chat and remove its worktree folder. Git keeps the branch and refuses removal while uncommitted files or unmerged commits remain."
          : "Close its terminals and delete this chat. The project folder stays on disk.",
      action: () => window.kairo.deleteWorkspace(item.id).then(apply),
    });
  /** Rename, pin, archive and delete are shared by the row menu and the command palette. */
  const workspaceCommands = (item: TaskWorkspace): ContextAction[] => {
    const label = item.name ?? item.branch ?? name(item.directory);
    return [
      {
        label: "Rename",
        disabled: pending,
        run: () => setRename({ id: item.id, title: label, workspace: true }),
      },
      {
        label: item.pinned ? "Unpin" : "Pin",
        disabled: pending,
        run: () => void action(() => window.kairo.pinWorkspace(item.id, !item.pinned)),
      },
      {
        label: "Archive",
        disabled: pending,
        run: () =>
          setConfirm({
            title: "Archive chat?",
            description:
              "Close this chat’s terminals and hide it. Files, branches, and agent session identities are kept. Restore it from Settings.",
            action: () => window.kairo.archiveWorkspace(item.id).then(apply),
          }),
      },
      { label: "Delete", disabled: pending, run: () => deleteWorkspace(item) },
    ];
  };
  const agentActions = (id: string): ContextAction[] => {
    const session = state?.sessions.find((session) => session.id === id);
    return session
      ? [
          {
            label: "Rename",
            disabled: pending,
            run: () => setRename({ id, title: session.title }),
          },
          {
            label: "Close",
            disabled: pending,
            run: () => void action(() => window.kairo.archiveSession(id)),
          },
        ]
      : [];
  };
  const shellNames = useMemo(() => shellLabels(state?.terminals ?? []), [state?.terminals]);
  /** Plain shells: rename, and close (which stops the shell, so the sidebar asks first). */
  const shellActions = (terminal: WorkspaceTerminal, ask = false): ContextAction[] => {
    const label = shellNames.get(terminal.id) ?? terminal.title;
    const close = () =>
      action(async () => {
        await window.kairo.closeTerminal(terminal.id);
        return window.kairo.bootstrap(true);
      });
    return [
      {
        label: "Rename",
        disabled: pending,
        run: () => setRename({ id: terminal.id, title: label, terminal: true }),
      },
      {
        label: ask ? "Delete" : "Close terminal",
        disabled: pending,
        run: () =>
          ask
            ? setConfirm({
                title: "Delete terminal?",
                description: `Stop “${label}” and anything running in it. Its output is not kept.`,
                action: async () => {
                  await window.kairo.closeTerminal(terminal.id);
                  apply(await window.kairo.bootstrap(true));
                },
              })
            : void close(),
      },
    ];
  };
  // Back and forward walk through the workspaces visited, like a browser.
  const history = useRef({ stack: [] as string[], index: -1 });
  const [, setHistoryTick] = useState(0);
  useEffect(() => {
    const current = state?.activeWorkspaceId;
    if (!current) return;
    const visited = history.current;
    if (visited.stack[visited.index] === current) return;
    visited.stack = [...visited.stack.slice(0, visited.index + 1), current];
    visited.index = visited.stack.length - 1;
    setHistoryTick((tick) => tick + 1);
  }, [state?.activeWorkspaceId]);
  const historyTarget = (delta: -1 | 1) => {
    const visited = history.current;
    const alive = (id: string) =>
      state?.workspaces.some((item) => item.id === id && !item.removedAt && !item.archivedAt);
    for (let at = visited.index + delta; at >= 0 && at < visited.stack.length; at += delta)
      if (alive(visited.stack[at])) return at;
    return undefined;
  };
  const stepHistory = (delta: -1 | 1) => {
    const at = historyTarget(delta);
    if (at === undefined) return;
    history.current.index = at;
    setHistoryTick((tick) => tick + 1);
    void chooseWorkspace(history.current.stack[at]);
  };
  // Panes: a tree of workspaces shown side by side. The active workspace's pane gets the full UI.
  const activeId = state?.activeWorkspaceId;
  const previousActive = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!state) return;
    const live = (id: string) =>
      state.workspaces.some((item) => item.id === id && !item.removedAt && !item.archivedAt);
    setLayout((current) => {
      let next = current ? prune(current, live) : undefined;
      if (activeId && live(activeId)) {
        if (!next) next = leaf(activeId);
        else if (!leafForWorkspace(next, activeId)) {
          const from = previousActive.current
            ? leafForWorkspace(next, previousActive.current)
            : undefined;
          next = setPaneWorkspace(next, (from ?? leaves(next)[0]).id, activeId);
        }
      }
      return next;
    });
    previousActive.current = activeId;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state?.workspaces, activeId]);
  const root = layout ?? blankLeaf;
  const paneLeaves = leaves(root);
  const primaryLeafId =
    (workspace ? leafForWorkspace(root, workspace.id)?.id : undefined) ?? paneLeaves[0].id;
  const paneTerminal = (item: Leaf) => {
    const own =
      state?.terminals.filter((t) => t.workspaceId === item.workspaceId && t.sessionId) ?? [];
    return (
      own.find((t) => t.id === paneTabs[item.id]) ??
      own.find((t) => t.sessionId && t.state === "running") ??
      own[0]
    );
  };
  // The Terminal tab shows this workspace's plain shells, one at a time.
  const panelShells =
    // In number order, so a refilled "Terminal 2" sits between 1 and 3 rather than at the end.
    (state?.terminals.filter((t) => !t.sessionId && t.workspaceId === workspace?.id) ?? []).sort(
      (a, b) => (a.number ?? 0) - (b.number ?? 0),
    );
  const panelShell =
    panelShells.find((t) => t.id === (workspace && panelChoice[workspace.id])) ?? panelShells[0];
  const toggleTerminal = () => {
    if (!workspace || workspace.removedAt || workspace.archivedAt || workspace.unavailable) return;
    if (contextOpen && contextTab === "terminal") return setContextOpen(false);
    setContextTab("terminal");
    setContextOpen(true);
    // Opening the tab for a workspace with no shell yet starts one.
    if (!panelShells.length) void newShell();
  };
  const placements: Record<string, Rect | undefined> = {};
  for (const item of paneLeaves) {
    const terminalId =
      item.id === primaryLeafId
        ? workspace?.archivedAt || operationId
          ? undefined
          : activeTerminalId
        : paneTerminal(item)?.id;
    if (terminalId) placements[terminalId] = rects[item.id];
  }
  const panelVisible = contextOpen && contextTab === "terminal" && !!workspace;
  if (panelVisible && panelShell) placements[panelShell.id] = rects["terminal-panel"];
  const focusPane = (item: Leaf) => {
    if (item.id === primaryLeafId || pending) return;
    const tab = paneTerminal(item);
    void chooseWorkspace(item.workspaceId, tab?.sessionId ? `session:${tab.sessionId}` : undefined);
  };
  const closePane = (leafId: string) => {
    const next = closeLeaf(root, leafId);
    if (!next) return;
    setLayout(next);
    if (leafId === primaryLeafId) void chooseWorkspace(leaves(next)[0].workspaceId);
  };
  const dropOn = (item: Leaf, zone: DropZone) => {
    const id = dragging;
    setDragging(undefined);
    if (!id || id === item.workspaceId) return;
    setLayout(
      zone === "center" ? setPaneWorkspace(root, item.id, id) : openBeside(root, item.id, zone, id),
    );
    void chooseWorkspace(id);
  };
  const closeButton = (item: Leaf) =>
    paneLeaves.length > 1 && (
      <Button
        variant="ghost"
        size="icon"
        className="size-8 shrink-0 rounded-md text-muted-foreground"
        aria-label="Close pane"
        title="Close pane"
        onClick={() => closePane(item.id)}
      >
        <X />
      </Button>
    );
  /** With one tab the strip is hidden, so that tab's actions live in the title menu instead. */
  const onlyTab = agentTabs.length + stoppedSessions.length === 1;
  const loneTerminal = onlyTab ? agentTabs[0] : undefined;
  const loneSession = onlyTab ? stoppedSessions[0] : undefined;
  const loneActions: ContextAction[] = (
    loneSession
      ? agentActions(loneSession.id)
      : loneTerminal?.sessionId
        ? agentActions(loneTerminal.sessionId)
        : loneTerminal
          ? [
              {
                label: "Close",
                disabled: pending,
                run: () =>
                  void action(async () => {
                    await window.kairo.closeTerminal(loneTerminal.id);
                    return window.kairo.bootstrap(true);
                  }),
              },
            ]
          : []
  ).map((item) => ({ ...item, label: `${item.label} tab` }));
  const renderLeaf = (item: Leaf) => {
    const drop = (
      <DropZones
        active={!!dragging && dragging !== item.workspaceId}
        onDrop={(zone) => dropOn(item, zone)}
      />
    );
    const first = item.id === paneLeaves[0].id;
    if (item.id !== primaryLeafId) {
      const owner = state?.workspaces.find((w) => w.id === item.workspaceId);
      const shown = paneTerminal(item);
      return (
        <SecondaryPane
          key={item.id}
          workspace={owner}
          terminals={
            state?.terminals.filter((t) => t.workspaceId === item.workspaceId && t.sessionId) ?? []
          }
          tabId={shown?.id}
          first={first}
          actions={owner ? workspaceCommands(owner) : undefined}
          onTab={(terminal) => setPaneTabs((tabs) => ({ ...tabs, [item.id]: terminal.id }))}
          onRename={(title) =>
            owner && void action(() => window.kairo.renameWorkspace(owner.id, title))
          }
          onFocus={() => focusPane(item)}
          onClose={() => closePane(item.id)}
        >
          <div className="pane-body relative flex min-h-0 flex-1 flex-col">
            <div className="agent-workspace" ref={register(item.id)}>
              {!shown && owner && (
                <HomeScreen
                  pending={pending}
                  chatId={owner.id}
                  location={owner.projectPath ? name(owner.projectPath) : "This computer"}
                  agents={installedAgents.map((agent) => ({ id: agent.id, name: agent.name }))}
                  onOpenChat={(id) => void chooseWorkspace(id)}
                  onShowBackground={showBackground}
                  onOpenProject={() => void action(() => window.kairo.openWorkspace())}
                  onNewChat={newChat}
                  projects={groups.map((group) => group.path)}
                  onStart={(options) => void startConversation(options)}
                />
              )}
            </div>
            {drop}
          </div>
        </SecondaryPane>
      );
    }
    const detailsVisible =
      detailsOpen &&
      !contextOpen &&
      !starting &&
      !!workspace &&
      !workspace.removedAt &&
      !workspace.archivedAt;
    return (
      <section
        key={item.id}
        className="pane pane-primary flex min-h-0 min-w-0 flex-1 flex-col"
        aria-label="Active pane"
      >
        <header className={`topbar ${first ? "topbar-first" : ""}`}>
          <WorkspaceTitle
            name={
              operationId
                ? (operation?.name ?? "Kairo")
                : workspace
                  ? (workspace.name ?? workspace.branch ?? name(workspace.directory))
                  : "Kairo"
            }
            actions={
              !operationId && workspace && !workspace.removedAt
                ? [...workspaceCommands(workspace), ...loneActions]
                : undefined
            }
            status={
              loneTerminal?.state === "running" &&
              (loneTerminal.activity === "working" || loneTerminal.activity === "waiting")
                ? {
                    className: activityClass[loneTerminal.activity],
                    label: activityLabel[loneTerminal.activity],
                  }
                : undefined
            }
            disabled={pending || !!workspace?.archivedAt}
            onRename={(title) =>
              workspace && void action(() => window.kairo.renameWorkspace(workspace.id, title))
            }
          />
          <TerminalTabs
            workspace={workspace}
            state={state}
            operationId={operationId}
            runningAgents={runningAgents}
            projectTabs={agentTabs}
            stoppedSessions={stoppedSessions}
            activeTerminalId={activeTerminalId}
            current={current}
            pending={pending}
            menuHandlers={menuHandlers}
            agentActions={agentActions}
            action={action}
            selectionVersion={selectionVersion}
          />
          <TopbarActions
            leading={
              <AgentStatusMenu
                items={agentStatus}
                agentName={(id) => state?.agents.find((agent) => agent.id === id)?.name ?? id}
                onOpen={(id) => void chooseWorkspace(id)}
              />
            }
            canOpenTerminal={
              !!workspace &&
              !workspace.removedAt &&
              !workspace.archivedAt &&
              !workspace.unavailable &&
              !creatingShell
            }
            canOpenTab={!pending && !!workspace && !workspace.archivedAt && !workspace.unavailable}
            canOpenPanel={!!accessId && !workspace?.removedAt}
            panelTab={contextOpen && contextTab !== "background" ? contextTab : undefined}
            onBackground={showBackground}
            backgroundOpen={contextOpen && contextTab === "background"}
            backgroundRunning={backgroundRunning}
            canOpenDetails={!!workspace && !workspace.removedAt && !workspace.archivedAt}
            detailsOpen={
              detailsOpen &&
              !contextOpen &&
              !!workspace &&
              !workspace.removedAt &&
              !workspace.archivedAt
            }
            onDetails={() => {
              if (contextOpen) {
                setContextOpen(false);
                setDetailsOpen(true);
              } else {
                setDetailsOpen((open) => !open);
              }
            }}
            changeCount={overview?.changes.length ?? 0}
            terminalCount={panelShells.length}
            onAgent={() => beginSession()}
            onPanel={(tab) => {
              if (tab === "terminal") return toggleTerminal();
              setContextTab(tab);
              setContextOpen(!(contextOpen && contextTab === tab));
            }}
          />
          {closeButton(item)}
        </header>
        <div className="pane-body relative flex min-h-0 flex-1">
          <div className="agent-workspace min-w-0 flex-1" ref={register(item.id)}>
            {operation && !workspace?.archivedAt && (
              <div className="preparation-panel" role="status">
                <h2>
                  {operation.name} · {operation.phase}
                </h2>
                {operation.error && <p className="file-error">{operation.error}</p>}
                {preparationOutput && <pre>{preparationOutput}</pre>}
                <div className="modal-actions">
                  {["checkout", "copy", "setup"].includes(operation.phase) ? (
                    <Button
                      variant="outline"
                      onClick={() =>
                        void action(() => window.kairo.cancelPreparation(operation.id))
                      }
                    >
                      Cancel preparation
                    </Button>
                  ) : (
                    operation.phase !== "ready" && (
                      <Button
                        variant="outline"
                        onClick={() =>
                          void action(() => window.kairo.retryPreparation(operation.id))
                        }
                      >
                        Retry preparation
                      </Button>
                    )
                  )}
                  {operation.workspaceId && (
                    <Button
                      variant="outline"
                      onClick={() => {
                        setOperationId(undefined);
                        void chooseWorkspace(operation.workspaceId!);
                      }}
                    >
                      Open chat
                    </Button>
                  )}
                </div>
              </div>
            )}
            {kairoView && workspace && (
              <HomeScreen
                pending={pending}
                chatId={workspace.id}
                location={workspace.projectPath ? name(workspace.projectPath) : "This computer"}
                agents={installedAgents.map((agent) => ({ id: agent.id, name: agent.name }))}
                onOpenChat={(id) => void chooseWorkspace(id)}
                onShowBackground={showBackground}
                onOpenProject={() => void action(() => window.kairo.openWorkspace())}
                onNewChat={newChat}
                projects={groups.map((group) => group.path)}
                onStart={(options) => void startConversation(options)}
              />
            )}
            {!activeTerminalId && !operationId && !workspace && !groups.length && (
              <HomeScreen
                pending={pending}
                agents={installedAgents.map((agent) => ({ id: agent.id, name: agent.name }))}
                onOpenProject={() => void action(() => window.kairo.openWorkspace())}
                onNewChat={newChat}
                projects={groups.map((group) => group.path)}
                onStart={(options) => void startConversation(options)}
              />
            )}
            {!activeTerminalId &&
              !operationId &&
              !kairoView &&
              (workspace || groups.length > 0) && (
                <div className="welcome">
                  <KairoLogo className="welcome-logo" />
                  <h1>
                    {workspace?.archivedAt
                      ? "Chat archived"
                      : current
                        ? "Agent terminal stopped"
                        : workspace
                          ? "Start an agent session"
                          : "Choose a chat"}
                  </h1>
                  <p>
                    {workspace?.archivedAt
                      ? "Restore this chat to open its agent and terminal tabs. Your files and session history are kept."
                      : current
                        ? "This chat and its agent session are saved."
                        : workspace
                          ? "Choose an installed agent and work in its terminal inside Kairo."
                          : "Pick one in the sidebar, or start a new chat."}
                  </p>
                  {workspace && (
                    <Button
                      disabled={
                        pending ||
                        !!workspace?.unavailable ||
                        (!!operation && ["checkout", "copy", "setup"].includes(operation.phase))
                      }
                      onClick={() =>
                        workspace?.archivedAt
                          ? void action(() => window.kairo.restoreWorkspace(workspace.id))
                          : current
                            ? void action(() => window.kairo.startSession(current.id))
                            : beginSession()
                      }
                    >
                      {workspace?.archivedAt
                        ? "Restore chat"
                        : current
                          ? "Open agent terminal"
                          : "New agent session"}
                    </Button>
                  )}
                </div>
              )}
          </div>
          {detailsVisible && workspace && (
            <ChatDetailsPanel
              workspace={workspace}
              pending={pending}
              onBootstrap={apply}
              onOpenReview={() => {
                setContextTab("changes");
                setContextOpen(true);
              }}
              onNewWorktree={(projectPath) => void openNewChat(projectPath, true)}
              onRunScript={runProjectScript}
              onOpenChat={(id) => void chooseWorkspace(id)}
              onOpenSession={(sessionId) =>
                void chooseWorkspace(workspace.id, `session:${sessionId}`)
              }
            />
          )}
          {drop}
        </div>
      </section>
    );
  };
  const chatStatusById = useMemo(
    () =>
      new Map(
        agentStatus.filter((entry) => entry.source === "chat").map((entry) => [entry.id, entry]),
      ),
    [agentStatus],
  );
  const terminalStatusById = useMemo(
    () =>
      new Map(
        agentStatus
          .filter((entry) => entry.source === "terminal")
          .map((entry) => [entry.id, entry]),
      ),
    [agentStatus],
  );

  const workspaceActivityAt = useCallback(
    (item: TaskWorkspace) => {
      const chatSince = chatStatusById.get(item.id)?.since ?? 0;
      const termSince = terminalStatusById.get(item.id)?.since ?? 0;
      const sessionAt = (state?.sessions ?? [])
        .filter((session) => session.workspaceId === item.id)
        .reduce((best, session) => Math.max(best, session.updatedAt), 0);
      return Math.max(chatSince, termSince, sessionAt, item.createdAt);
    },
    [chatStatusById, terminalStatusById, state?.sessions],
  );

  const renderWorkspace = (item: TaskWorkspace) => {
    const op = state?.operations.find((op) => op.workspaceId === item.id);
    const label = item.name ?? item.branch ?? name(item.directory);
    const termActivity = workspaceActivity(item.id);
    const chatState = chatStatusById.get(item.id);
    const termState = terminalStatusById.get(item.id);
    const sessions = (state?.sessions ?? [])
      .filter((session) => session.workspaceId === item.id)
      .sort((a, b) => a.updatedAt - b.updatedAt);
    const usedSessionIds = sessions.map((session) => session.agentId);
    const runningIds = (state?.terminals ?? [])
      .filter((t) => t.workspaceId === item.id && t.state === "running")
      .map((t) => detectAgent(t.foreground, state?.agents ?? [], [...usedSessionIds].reverse())?.id)
      .filter((id): id is string => !!id);
    // Distinct agents in chronological order so the most recently active sits rightmost.
    const orderedAgents: string[] = [];
    const pushAgent = (id: string) => {
      const existing = orderedAgents.indexOf(id);
      if (existing >= 0) orderedAgents.splice(existing, 1);
      orderedAgents.push(id);
    };
    for (const id of usedSessionIds) pushAgent(id);
    for (const id of chatState?.agentIds ?? (chatState?.agentId ? [chatState.agentId] : []))
      pushAgent(id);
    for (const id of runningIds) pushAgent(id);

    // Opening a workspace from the sidebar shows its agent, not whichever shell was last open.
    const lastSession = sessions.at(-1);
    const agentTab = lastSession ? `session:${lastSession.id}` : undefined;

    const working = chatState?.state === "working" || termActivity === "working";
    const needsYou = !working && (chatState?.state === "needs_you" || termActivity === "waiting");
    const failed =
      !working &&
      !needsYou &&
      (item.unavailable || chatState?.state === "failed" || termActivity === "error");
    const workingSince =
      chatState?.state === "working"
        ? chatState.since
        : termState?.state === "working"
          ? termState.since
          : 0;

    const lastAt = workspaceActivityAt(item);
    const projectLabel = item.projectPath ? name(item.projectPath) : undefined;
    const branchLabel = item.branch ?? (item.kind === "worktree" ? "worktree" : undefined);
    const showFooter = !!branchLabel || orderedAgents.length > 0;

    return (
      <div
        key={item.id}
        data-workspace-id={item.id}
        className={`session-row workspace-row ${workspace?.id === item.id ? "selected" : ""}`}
        {...menuHandlers(`${label} actions`, workspaceCommands(item))}
        draggable={!pending}
        onDragStart={(event) => {
          event.dataTransfer.setData("application/x-kairo-workspace", item.id);
          event.dataTransfer.effectAllowed = "move";
          setDragging(item.id);
        }}
        onDragEnd={() => setDragging(undefined)}
      >
        <button
          className="session workspace-card"
          aria-current={workspace?.id === item.id ? "page" : undefined}
          disabled={pending}
          onClick={() => void chooseWorkspace(item.id, agentTab)}
        >
          <span className="flex w-full items-center justify-between gap-2 text-xs">
            <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
              {projectLabel ? (
                <>
                  <span
                    className={`inline-flex size-4 shrink-0 items-center justify-center rounded text-[9px] font-semibold tracking-tight ${monogramTone(projectLabel)}`}
                    aria-hidden="true"
                  >
                    {projectMonogram(projectLabel)}
                  </span>
                  <span className="truncate text-xs">{projectLabel}</span>
                </>
              ) : (
                <>
                  <SquareDashed className="size-3.5 shrink-0 opacity-70" aria-hidden="true" />
                  <span className="truncate text-xs">No project</span>
                </>
              )}
              {item.pinned && <Pin className="size-3 shrink-0 opacity-70" aria-label="Pinned" />}
            </span>
            <span className="shrink-0 text-[11px] tabular-nums">
              {working ? (
                <span className="inline-flex items-center gap-1 font-medium text-sky-600 dark:text-sky-400">
                  <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                  {workingSince > 0 ? <Elapsed since={workingSince} /> : "Working"}
                </span>
              ) : needsYou ? (
                <span className="font-medium text-warning">Needs you</span>
              ) : failed ? (
                <span className="font-medium text-destructive">
                  {item.unavailable ? "Unavailable" : "Failed"}
                </span>
              ) : op && op.phase !== "ready" ? (
                <span className="text-muted-foreground">{op.phase}</span>
              ) : (
                <span className="text-muted-foreground/80">
                  <Ago at={lastAt} />
                </span>
              )}
            </span>
          </span>
          <span className="block w-full truncate text-[13.5px] font-medium leading-snug text-foreground">
            {label}
          </span>
          {showFooter && (
            <span className="flex w-full items-center justify-between gap-2 pt-0.5">
              <span className="flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground">
                {branchLabel && (
                  <>
                    {item.kind === "worktree" ? (
                      <FolderGit2 className="size-3 shrink-0 opacity-75" aria-hidden="true" />
                    ) : (
                      <GitBranch className="size-3 shrink-0 opacity-75" aria-hidden="true" />
                    )}
                    <span className="truncate font-mono" title={branchLabel}>
                      {branchLabel}
                    </span>
                  </>
                )}
              </span>
              {orderedAgents.length > 0 && (
                <span className="ml-auto flex shrink-0 items-center gap-1.5">
                  {orderedAgents.map((id, index) => (
                    <AgentIcon
                      key={id}
                      agentId={id}
                      name={state?.agents.find((agent) => agent.id === id)?.name ?? id}
                      active={index === orderedAgents.length - 1}
                    />
                  ))}
                </span>
              )}
            </span>
          )}
        </button>
      </div>
    );
  };
  const commands: PaletteCommand[] = [
    ...(workspace && !workspace.removedAt
      ? [
          ...workspaceCommands(workspace)
            .filter((command) => !command.disabled)
            .map((command) => ({
              label: `${command.label} chat`,
              detail: workspace.name ?? workspace.branch ?? name(workspace.directory),
              run: command.run,
            })),
          ...(workspace.projectPath
            ? [
                {
                  label: "Project setup",
                  detail: `Setup script and files to copy · ${name(workspace.projectPath)}`,
                  run: () => setProjectSettings(workspace.projectPath),
                },
              ]
            : []),
        ]
      : []),
    { label: "New chat", run: () => setNewChatChoice({ current: workspace?.projectPath }) },
    { label: "Open project folder", run: () => void action(() => window.kairo.openWorkspace()) },
    { label: "Settings", run: () => setSettings(true) },
    {
      label: "Keyboard shortcuts",
      run: () => {
        setSettingsTab("shortcuts");
        setSettings(true);
      },
    },
    ...(["system", "dark", "light"] as const).map((choice) => ({
      label: `Theme: ${choice[0].toUpperCase()}${choice.slice(1)}`,
      run: () => setThemeChoice(choice),
    })),
  ];
  const installedAgents = state?.agents.filter((agent) => agent.installed) ?? [];
  const listAll = showAllAgents || (!detecting && !installedAgents.length);
  const agentPicker = () => (
    <AgentPicker
      agents={state?.agents ?? []}
      installed={installedAgents}
      listAll={listAll}
      detecting={detecting}
      agentId={agentId}
      query={agentQuery}
      showAll={showAllAgents}
      onAgent={setAgentId}
      onQuery={setAgentQuery}
      onToggleAll={() => setShowAllAgents((value) => !value)}
      onInstall={(id) =>
        void window.kairo.openAgentHomepage(id).catch((cause) => setError(message(cause)))
      }
    />
  );
  return (
    <div
      ref={paneArea}
      className={`app-shell ${dragging ? "dragging" : ""} ${contextOpen && !starting && accessId && workspace ? "review-open" : ""} ${sidebarOpen ? "" : "sidebar-closed"} ${resizing === "sidebar" ? "sidebar-resizing" : ""}`}
      data-theme={theme}
      style={
        {
          "--sidebar-width": `${sidebarWidth}px`,
          "--context-width": `${contextWidth}px`,
        } as React.CSSProperties
      }
    >
      <WindowControls
        sidebarOpen={sidebarOpen}
        canBack={historyTarget(-1) !== undefined}
        canForward={historyTarget(1) !== undefined}
        onToggle={() => setSidebarOpen((value) => !value)}
        onBack={() => stepHistory(-1)}
        onForward={() => stepHistory(1)}
      />
      <Sidebar
        hidden={!sidebarOpen}
        pending={pending}
        state={state}
        groups={groups}
        chats={chats}
        activityAt={workspaceActivityAt}
        renderWorkspace={renderWorkspace}
        menuHandlers={menuHandlers}
        projectActions={projectActions}
        action={action}
        chooseNewChat={(current) =>
          setNewChatChoice({ current: current ?? workspace?.projectPath })
        }
        onSearch={() => setPalette("jump")}
        setWorkspaceDialog={setWorkspaceDialog}
        setOperationId={setOperationId}
        setSettings={setSettings}
      />
      {sidebarOpen && resizeHandle("sidebar")}
      <main className="conversation">
        {starting && (
          <header className="topbar topbar-first">
            <strong className="text-sm">New session</strong>
          </header>
        )}
        {error && (
          <div className="desktop-error" role="alert">
            {error}
            <Button
              variant="ghost"
              size="sm"
              aria-label="Dismiss error"
              onClick={() => setError("")}
            >
              ×
            </Button>
          </div>
        )}
        {starting && (
          <NewSession
            projects={groups.map((group) => group.path)}
            agents={installedAgents.map((agent) => ({ id: agent.id, name: agent.name }))}
            pending={pending}
            error=""
            onStart={(options) => void startConversation(options)}
          />
        )}
        <div className="pane-area relative flex min-h-0 flex-1" hidden={starting}>
          <div className="flex min-h-0 min-w-0 flex-1">
            <SplitLayout
              node={root}
              onResize={(next) => setLayout((current) => next(current ?? root))}
              renderLeaf={renderLeaf}
            />
          </div>
        </div>
      </main>

      {contextOpen && !starting && accessId && workspace && (
        <aside className="workbench" id="workspace-panel" aria-label="Workspace files and review">
          {resizeHandle("context")}
          {contextTab === "terminal" && (
            <TerminalPanel
              shells={panelShells}
              labels={shellNames}
              selectedId={panelShell?.id}
              slotRef={register("terminal-panel")}
              creating={creatingShell}
              onSelect={(terminal) =>
                setPanelChoice((all) => ({ ...all, [terminal.workspaceId]: terminal.id }))
              }
              onAdd={() => void newShell()}
              onRename={(terminal) =>
                setRename({
                  id: terminal.id,
                  title: shellNames.get(terminal.id) ?? terminal.title,
                  terminal: true,
                })
              }
              onClose={(terminal) =>
                void action(async () => {
                  await window.kairo.closeTerminal(terminal.id);
                  return window.kairo.bootstrap(true);
                })
              }
              menuHandlers={menuHandlers}
              shellActions={(terminal) => shellActions(terminal)}
              onClosePanel={() => setContextOpen(false)}
            />
          )}
          <Suspense fallback={<p className="empty-small">Loading…</p>}>
            {contextTab === "terminal" ? null : contextTab === "background" ? (
              <BackgroundPanel
                key={workspace.id}
                workspaceId={workspace.id}
                onClose={() => setContextOpen(false)}
              />
            ) : contextTab === "files" ? (
              <FileBrowser
                key={workspace.id}
                sessionId={accessId}
                changes={overview?.changes ?? []}
                revision={revision}
                onClose={() => setContextOpen(false)}
                target={target?.workspaceId === workspace.id ? target : undefined}
              />
            ) : (
              <ReviewPanel
                key={workspace.id}
                sessionId={accessId}
                workspaceId={workspace.id}
                overview={overview}
                error={reviewError}
                scope={scope}
                canReviewTask={!!workspace.baseCommit}
                revision={revision}
                onScope={setScope}
                onClose={() => setContextOpen(false)}
              />
            )}
          </Suspense>
        </aside>
      )}
      <SettingsDialog
        open={settings}
        onClose={() => setSettings(false)}
        tab={settingsTab}
        onTab={setSettingsTab}
        theme={themeChoice}
        onTheme={setThemeChoice}
        state={state}
        archived={archived}
        archivedChats={archivedChats}
        pending={pending}
        run={action}
        apply={apply}
        confirm={setConfirm}
        deleteWorkspace={deleteWorkspace}
      />
      {rowMenu && (
        <ContextMenu
          key={`${rowMenu.x}:${rowMenu.y}:${rowMenu.label}`}
          menu={rowMenu}
          close={closeRowMenu}
        />
      )}
      {workspaceDialog !== undefined && state && (
        <WorkspaceDialog
          initialProject={workspaceDialog}
          state={state}
          apply={(value) => {
            apply(value);
            const op = value.operations.find(
              (op) => !state.operations.some((old) => old.id === op.id),
            );
            if (op) setOperationId(op.id);
          }}
          close={() => setWorkspaceDialog(undefined)}
        />
      )}
      {newChatChoice && (
        <NewChatDialog
          folders={recentProjects(
            groups.map((group) => group.path),
            state?.workspaces ?? [],
            workspaceActivityAt,
          )}
          current={newChatChoice.current}
          error={newChatChoice.error}
          pending={pending}
          onOpen={(path, worktree) => void openNewChat(path, worktree)}
          onNoProject={() => void openNewChat()}
          onBrowse={() =>
            void window.kairo.pickWorkspace().then((path) => {
              if (path) void openNewChat(path);
            })
          }
          close={() => setNewChatChoice(undefined)}
        />
      )}
      {projectSettings && (
        <ProjectSettings project={projectSettings} close={() => setProjectSettings(undefined)} />
      )}
      {palette && state && (
        <WorkspacePalette
          kind={palette}
          state={state}
          workspace={workspace}
          commands={commands}
          close={() => setPalette(undefined)}
          select={(id, tab) => void chooseWorkspace(id, tab)}
          file={(path) => {
            setContextTab("files");
            setContextOpen(true);
            if (workspace) setTarget({ path, nonce: Date.now(), workspaceId: workspace.id });
          }}
        />
      )}
      {newOpen && (
        <NewSessionDialog
          workspace={workspace}
          isChat={!workspace?.projectPath}
          runningAgents={runningAgents}
          picker={agentPicker()}
          error={error}
          pending={pending}
          canOpen={
            !pending &&
            !detecting &&
            !!workspace &&
            !!state?.agents.find((agent) => agent.id === agentId)?.installed
          }
          onClose={() => setNewOpen(false)}
          onSeparateWorkspace={() => {
            setNewOpen(false);
            if (workspace?.projectPath) setWorkspaceDialog(workspace.projectPath);
          }}
          onOpen={() => void create()}
        />
      )}
      {rename && (
        <RenameDialog
          noun={rename.terminal ? "terminal" : rename.workspace ? "chat" : "session"}
          value={rename.title}
          pending={pending}
          onChange={(title) => setRename({ ...rename, title })}
          onClose={() => setRename(undefined)}
          onSubmit={() =>
            void action(async () => {
              if (rename.terminal) {
                await window.kairo.renameTerminal(rename.id, rename.title);
                return undefined;
              }
              return rename.workspace
                ? window.kairo.renameWorkspace(rename.id, rename.title)
                : window.kairo.renameSession(rename.id, rename.title);
            }).then(() => setRename(undefined))
          }
        />
      )}
      {confirm && (
        <ConfirmDialog
          title={confirm.title}
          description={confirm.description}
          error={error}
          pending={pending}
          onClose={() => setConfirm(undefined)}
          onConfirm={() => {
            setPending(true);
            setError("");
            void confirm
              .action()
              .then(() => setConfirm(undefined))
              .catch((cause) => setError(message(cause)))
              .finally(() => setPending(false));
          }}
        />
      )}
      <Suspense fallback={null}>
        <AgentTerminals
          terminals={state?.terminals ?? []}
          placements={placements}
          focusedId={panelVisible && panelShell ? panelShell.id : activeTerminalId}
          onError={onError}
        />
      </Suspense>
      <ZoomIndicator />
    </div>
  );
}

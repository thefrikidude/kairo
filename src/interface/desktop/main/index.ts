import {
  app,
  BrowserWindow,
  dialog,
  shell,
  ipcMain,
  screen,
  systemPreferences,
  Menu,
  nativeImage,
  Notification,
  Tray,
  type MenuItemConstructorOptions,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from "electron";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { readSavedZoom, writeSavedZoom, ZOOM_MAX, ZOOM_MIN } from "./zoom-state.js";
import { pathToFileURL } from "node:url";
import { backendReadiness } from "./backend-readiness.js";
import { connectOrStart, stopDaemonProcess } from "./daemon-launcher.js";
import type { DaemonClient } from "../backend/daemon/client.js";
import { HostClients, LOCAL_HOST_ID } from "./host-clients.js";
import { RespawnThrottle } from "../backend/daemon/respawn-throttle.js";
import { ensureStateDir } from "../../../infrastructure/filesystem/platform-paths.js";
import { announce, attention, badgeText, notice, subscriptText, tooltip } from "./attention.js";
import type { AgentStatus } from "../../../domain/chat.js";
import { terminalAgentCatalog } from "../../../infrastructure/agents/terminal-agent-catalog.js";

const appRoot = process.cwd();
const appIconPath = join(appRoot, "src/interface/desktop/assets/kairo-icon.png");
// Menu bar icon: a black glyph on transparent. The "Template" suffix lets macOS tint it for the
// light or dark menu bar; the @2x file is picked up automatically on Retina screens.
const trayIconPath = join(appRoot, "src/interface/desktop/assets/kairo-trayTemplate.png");
let mainWindow: BrowserWindow | undefined;
let backend: ChildProcessWithoutNullStreams | undefined;
let backendReady: Promise<void>;
let nextRequestId = 0;
const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();

function send(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

/** Zoom steps of 10%, within a range where the layout stays usable. */
let zoomFactor = 1;

const zoomFile = () => join(app.getPath("userData"), "window-state.json");
/** `announce` is false when restoring the saved zoom at launch, which should not pop the pill. */
function setZoom(next: number, announce = true): number {
  zoomFactor = Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, next)) * 10) / 10;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.setZoomFactor(zoomFactor);
    // The top bar scales with the page, so keep the traffic lights centred in it.
    if (process.platform === "darwin")
      mainWindow.setWindowButtonPosition({
        x: Math.round(18 * zoomFactor),
        y: Math.round(22 * zoomFactor - 7),
      });
  }
  if (announce) writeSavedZoom(zoomFile(), zoomFactor);
  send("zoom:changed", { percent: Math.round(zoomFactor * 100), announce });
  return Math.round(zoomFactor * 100);
}

let dragTimer: ReturnType<typeof setInterval> | undefined;
/**
 * Moves the window with the cursor until stopped. Electron places CSS drag regions wrongly while
 * the page is zoomed, so the zoomed top bar asks for this instead. The cursor is read here, in
 * screen coordinates, so the page zoom cannot skew it.
 */
function dragWindow(active: boolean): void {
  clearInterval(dragTimer);
  dragTimer = undefined;
  const win = mainWindow;
  if (!active || !win || win.isDestroyed() || win.isFullScreen()) return;
  const from = screen.getCursorScreenPoint();
  const [x, y] = win.getPosition();
  const giveUpAt = Date.now() + 60_000;
  dragTimer = setInterval(() => {
    // A missed mouse-up must not leave the window following the cursor.
    if (win.isDestroyed() || Date.now() > giveUpAt) return dragWindow(false);
    const now = screen.getCursorScreenPoint();
    // A click that has not moved leaves the window alone, so a double-click can resize it.
    if (now.x === from.x && now.y === from.y) return;
    win.setPosition(x + now.x - from.x, y + now.y - from.y);
  }, 8);
}

/** What macOS does for a double-clicked title bar, following the user's system setting. */
function titleBarDoubleClick(): void {
  const win = mainWindow;
  if (!win || win.isDestroyed() || win.isFullScreen()) return;
  const action = systemPreferences.getUserDefault("AppleActionOnDoubleClick", "string");
  if (action === "None") return;
  if (action === "Minimize") win.minimize();
  else if (win.isMaximized()) win.unmaximize();
  else win.maximize();
}

function buildMenu(): Menu {
  const zoomItems: MenuItemConstructorOptions[] = [
    { label: "Actual Size", accelerator: "CmdOrCtrl+0", click: () => setZoom(1) },
    { label: "Zoom In", accelerator: "CmdOrCtrl+Plus", click: () => setZoom(zoomFactor + 0.1) },
    // The unshifted key on most layouts; hidden so the menu lists one Zoom In.
    {
      label: "Zoom In",
      accelerator: "CmdOrCtrl+=",
      visible: false,
      click: () => setZoom(zoomFactor + 0.1),
    },
    { label: "Zoom Out", accelerator: "CmdOrCtrl+-", click: () => setZoom(zoomFactor - 0.1) },
  ];
  const template: MenuItemConstructorOptions[] = [
    ...(process.platform === "darwin" ? [{ role: "appMenu" as const }] : []),
    { role: "fileMenu" },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        ...zoomItems,
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    { role: "windowMenu" },
  ];
  return Menu.buildFromTemplate(template);
}

function assertTrusted(event: IpcMainEvent | IpcMainInvokeEvent): void {
  const sender = event.sender;
  const trusted = !!mainWindow && sender === mainWindow.webContents;
  if (!trusted || event.senderFrame !== sender.mainFrame)
    throw new Error("Untrusted desktop IPC sender.");
}

// The backend runs as a daemon that outlives this app, unless KAIRO_BACKEND=stdio asks for the
// older child process that stops with it (the verification harness does, so nothing is left behind).
const useDaemon = process.env.KAIRO_BACKEND !== "stdio";
let quitting = false;
/** Set by "Quit and stop agents": the daemon is stopped even with work in progress. */
let stopEverything = false;
const respawns = new RespawnThrottle();
// Only the local daemon is registered for now, so every renderer request goes to it and a lost
// connection always means reconnecting `local`.
const hosts = new HostClients<DaemonClient>(() => {
  if (quitting) return;
  send("runtime:error", { error: "Lost the connection to the Kairo backend. Reconnecting…" });
  backendReady = reconnect();
});

function onBackendEvent(event: string, payload: unknown): void {
  send(event, payload);
  if (event === "chat:changed" || event === "sessions:changed") scheduleAttention();
}

async function connectDaemon(): Promise<void> {
  const directory = await ensureStateDir();
  const entry = join(appRoot, "out/main/daemon.js");
  // Another build of the code means another daemon: the file's age tells builds apart.
  const built = await stat(entry).then(
    (info) => Math.round(info.mtimeMs),
    () => 0,
  );
  const client = await connectOrStart({
    directory,
    entry,
    nodeExecutable: process.env.KAIRO_NODE_EXECUTABLE || "node",
    build: `${app.getVersion()}+${built}`,
    throttle: respawns,
    onEvent: onBackendEvent,
    log: (message) => console.error(`[kairo daemon] ${message}`),
  });
  hosts.register(LOCAL_HOST_ID, client);
}

/** Connects again with growing pauses until the backend answers, so a restart is a blip. */
async function reconnect(): Promise<void> {
  for (let delay = 500; !quitting; delay = Math.min(delay * 2, 10_000)) {
    try {
      await connectDaemon();
      // The UI reads everything again: what happened while the connection was down is unknown.
      send("sessions:changed", undefined);
      send("runtime:error", { error: "" });
      return;
    } catch (error) {
      send("runtime:error", { error: (error as Error).message });
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

function startBackend(): Promise<void> {
  if (!useDaemon) return startChildBackend();
  backendReady = connectDaemon();
  return backendReady;
}

function startChildBackend(): Promise<void> {
  const root = appRoot;
  const entry = join(root, "out/main/backend.js");
  backend = spawn(process.env.KAIRO_NODE_EXECUTABLE || "node", [entry], {
    cwd: root,
    stdio: ["pipe", "pipe", "pipe"],
  });
  backend.stderr.on("data", (chunk: Buffer) =>
    console.error(`[kairo backend] ${chunk.toString().trimEnd()}`),
  );
  backend.on("error", (error) => {
    for (const request of pending.values()) request.reject(error);
    pending.clear();
    send("runtime:error", { error: error.message });
  });
  backend.on("exit", (code) => {
    const error = new Error(`Kairo runtime stopped${code === null ? "" : ` (${code})`}.`);
    for (const request of pending.values()) request.reject(error);
    pending.clear();
    if (!backendShutdownComplete) send("runtime:error", { error: error.message });
  });
  const readiness = backendReadiness(backend);
  const lines = createInterface({ input: backend.stdout });
  lines.on("line", (line) => {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return console.error(`[kairo backend] Invalid protocol message: ${line}`);
    }
    if (message.event === "ready") {
      readiness.succeed();
      return;
    }
    if (message.event === "ready_error") {
      readiness.fail(new Error(String(message.payload)));
      return;
    }
    if (typeof message.event === "string") {
      onBackendEvent(message.event, message.payload);
      return;
    }
    if (typeof message.id !== "number") return;
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (typeof message.error === "string") request.reject(new Error(message.error));
    else request.resolve(message.result);
  });
  backendReady = readiness.ready;
  return readiness.ready;
}

async function request<T>(method: string, args: unknown[] = []): Promise<T> {
  await backendReady;
  if (useDaemon) return hosts.get(LOCAL_HOST_ID).request<T>(method, args);
  if (!backend || backend.killed || !backend.stdin.writable)
    throw new Error("Kairo runtime is unavailable.");
  const id = ++nextRequestId;
  const response = new Promise<T>((resolveResponse, rejectResponse) => {
    pending.set(id, {
      resolve: resolveResponse as (value: unknown) => void,
      reject: rejectResponse,
    });
  });
  backend.stdin.write(`${JSON.stringify({ id, method, args })}\n`);
  return response;
}

function registerIpc(): void {
  const handle = (channel: string, method: string) =>
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      assertTrusted(event);
      return request(method, args);
    });
  ipcMain.handle("zoom:adjust", (event, delta: unknown) => {
    assertTrusted(event);
    return setZoom(zoomFactor + (typeof delta === "number" ? delta : 0));
  });
  ipcMain.handle("app:open-external", async (event, link: unknown) => {
    assertTrusted(event);
    const url = new URL(String(link));
    if (url.protocol !== "https:" && url.protocol !== "http:")
      throw new Error("Only web links can be opened.");
    await shell.openExternal(url.href);
  });
  ipcMain.handle("window:drag", (event, active: unknown) => {
    assertTrusted(event);
    dragWindow(active === true);
  });
  ipcMain.handle("window:double-click", (event) => {
    assertTrusted(event);
    titleBarDoubleClick();
  });
  ipcMain.handle("zoom:reset", (event) => {
    assertTrusted(event);
    return setZoom(1);
  });
  handle("desktop:bootstrap", "bootstrap");
  handle("settings:orchestrator", "settings:orchestrator");
  handle("sessions:archived", "sessions:archived");
  handle("workspace:operation", "workspace:operation");
  handle("terminal:list", "terminal:list");
  handle("terminal:create", "terminal:create");
  handle("terminal:attach", "terminal:attach");
  handle("terminal:detach", "terminal:detach");
  handle("terminal:ack", "terminal:ack");
  handle("terminal:write", "terminal:write");
  handle("terminal:resize", "terminal:resize");
  handle("terminal:close", "terminal:close");
  handle("terminal:rename", "terminal:rename");
  handle("chat:thread", "chat:thread");
  handle("chat:overview", "chat:overview");
  handle("usage:get", "usage:get");
  handle("usage:refresh", "usage:refresh");
  handle("chat:background-output", "chat:background-output");
  handle("chat:append", "chat:append");
  handle("chat:send", "chat:send");
  handle("chat:prepare", "chat:prepare");
  handle("chat:config", "chat:config");
  handle("chat:answer", "chat:answer");
  handle("chat:cancel", "chat:cancel");
  handle("chat:import", "chat:import");

  ipcMain.handle("workspace:open", async (event) => {
    assertTrusted(event);
    const result = await dialog.showOpenDialog(mainWindow!, { properties: ["openDirectory"] });
    if (result.canceled || !result.filePaths[0]) return undefined;
    return request("workspace:open", [result.filePaths[0]]);
  });
  ipcMain.handle("workspace:pick", async (event) => {
    assertTrusted(event);
    const result = await dialog.showOpenDialog(mainWindow!, { properties: ["openDirectory"] });
    return result.canceled ? undefined : result.filePaths[0];
  });
  handle("session:open", "session:open");
  handle("session:new", "session:new");
  handle("session:start", "session:start");
  handle("session:stop", "session:stop");
  handle("session:native", "session:native");
  handle("session:rename", "session:rename");
  handle("session:archive", "session:archive");
  handle("session:restore", "session:restore");
  handle("session:delete", "session:delete");
  handle("sessions:delete-archived", "sessions:delete-archived");
  handle("worktrees:list", "worktrees:list");
  handle("worktrees:remove", "worktrees:remove");
  handle("project:remove", "project:remove");
  handle("chat:create", "chat:create");
  handle("workspace:delete", "workspace:delete");
  handle("workspace:select", "workspace:select");
  for (const action of [
    "create",
    "preferences",
    "refs",
    "refresh",
    "rename",
    "pin",
    "archive",
    "restore",
    "tab",
    "cancel",
    "retry",
  ])
    handle(`workspace:${action}`, `workspace:${action}`);
  handle("agents:refresh", "agents:refresh");
  handle("workspace:directory", "workspace:directory");
  handle("workspace:snapshot", "workspace:snapshot");
  handle("workspace:search", "workspace:search");
  handle("workspace:review", "workspace:review");
  handle("workspace:diff", "workspace:diff");
  handle("workspace:details", "workspace:details");
  handle("workspace:switch-branch", "workspace:switch-branch");
  handle("workspace:commit", "workspace:commit");
  handle("workspace:push", "workspace:push");
  handle("workspace:create-pr", "workspace:create-pr");
  ipcMain.handle("agents:homepage", async (event, agentId: unknown) => {
    assertTrusted(event);
    const url = new URL(await request<string>("agents:homepage", [agentId]));
    if (url.protocol !== "https:") throw new Error("Invalid agent installation link.");
    await shell.openExternal(url.href);
  });
  ipcMain.handle("workspace:open-cursor", async (event, sessionId: unknown, filePath: unknown) => {
    assertTrusted(event);
    if (process.platform !== "darwin")
      throw new Error("Opening changed files in Cursor is currently supported on macOS.");
    const absolutePath = await request<string>("workspace:cursor-path", [sessionId, filePath]);
    await new Promise<void>((resolveOpen, rejectOpen) => {
      execFile("open", ["-a", "Cursor", "--", absolutePath], (error) => {
        if (error) rejectOpen(new Error(`Could not open Cursor: ${error.message}`));
        else resolveOpen();
      });
    });
  });
}

const webPreferences = {
  preload: join(appRoot, "out/preload/index.cjs"),
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
};

/** Windows load only the bundled renderer (or the dev server) and never open or navigate elsewhere. */
function loadRenderer(window: BrowserWindow, hash = ""): void {
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  const localUrl = pathToFileURL(join(appRoot, "out/renderer/index.html")).href;
  window.webContents.on("will-navigate", (event, url) => {
    const target = new URL(url);
    target.hash = "";
    if (devUrl && target.origin === new URL(devUrl).origin) return;
    if (!devUrl && target.href === localUrl) return;
    event.preventDefault();
  });
  if (devUrl) void window.loadURL(hash ? `${devUrl}#${hash}` : devUrl);
  else void window.loadFile(join(appRoot, "out/renderer/index.html"), hash ? { hash } : undefined);
}

/** Brings the window back, or opens a new one when it was closed. */
function showWindow(): void {
  if (!mainWindow) return createWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// Closing the window leaves Kairo and any agent replying in it running on macOS. The menu bar
// item shows that, and is the way to reopen the window or quit for good.
let tray: Tray | undefined;
function createTray(): void {
  if (process.platform !== "darwin") return;
  const icon = nativeImage.createFromPath(trayIconPath);
  icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip("Kairo is running");
  tray.setContextMenu(trayMenu());
  scheduleAttention();
}

// The menu bar item and the Dock icon show how many chats need the user, and a desktop
// notification says so when Kairo is not in front. Chats are read again shortly after any change.
let attentionTimer: ReturnType<typeof setTimeout> | undefined;
let attentionSeen: Set<string> | undefined;
let attentionNow = attention([]);
function scheduleAttention(): void {
  if (attentionTimer) return;
  attentionTimer = setTimeout(() => {
    attentionTimer = undefined;
    void refreshAttention();
  }, 400);
}
async function refreshAttention(): Promise<void> {
  let statuses: AgentStatus[];
  try {
    statuses = await request<AgentStatus[]>("chat:overview");
  } catch {
    return;
  }
  attentionNow = attention(statuses);
  const badge = badgeText(attentionNow);
  app.dock?.setBadge(badge);
  tray?.setTitle(subscriptText(attentionNow));
  tray?.setToolTip(tooltip(attentionNow));
  tray?.setContextMenu(trayMenu());
  const { fresh, seen } = announce(attentionSeen, attentionNow);
  attentionSeen = seen;
  if (!fresh.length || (mainWindow?.isFocused() && mainWindow.isVisible())) return;
  const names = new Map(terminalAgentCatalog.map((agent) => [agent.id, agent.name]));
  for (const item of fresh.slice(0, 3)) {
    const words = notice(item, (id) => (id && names.get(id)) || "An agent");
    const popup = new Notification(words);
    popup.on("click", () => openChat(item.id));
    popup.show();
  }
}
function openChat(id: string): void {
  showWindow();
  send("attention:open", id);
}
function trayMenu(): Menu {
  const waiting = attentionNow.items.slice(0, 6).map((item) => ({
    label: `${item.state === "failed" ? "Failed" : "Needs you"}: ${item.title}`.slice(0, 60),
    click: () => openChat(item.id),
  }));
  return Menu.buildFromTemplate([
    ...(waiting.length ? [...waiting, { type: "separator" as const }] : []),
    { label: "Open Kairo", click: showWindow },
    { type: "separator" },
    { label: "Quit Kairo", click: () => app.quit() },
    ...(useDaemon
      ? [
          {
            label: "Quit and stop agents",
            click: () => {
              stopEverything = true;
              app.quit();
            },
          },
        ]
      : []),
  ]);
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 900,
    minHeight: 640,
    title: "Kairo",
    icon: appIconPath,
    // The top bar draws into the title bar area, like Claude's desktop app; only the traffic
    // lights stay native.
    ...(process.platform === "darwin"
      ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 18, y: 15 } }
      : {}),
    webPreferences,
  });
  loadRenderer(mainWindow);
  // Reopen at the zoom the app was quit at; this also tells the renderer which zoom it is at.
  mainWindow.webContents.once("did-finish-load", () => setZoom(readSavedZoom(zoomFile()), false));
  mainWindow.on("closed", () => {
    mainWindow = undefined;
  });
}

app
  .whenReady()
  .then(async () => {
    app.setName("Kairo");
    if (process.platform === "darwin") {
      app.dock?.setIcon(nativeImage.createFromPath(appIconPath));
    }
    await startBackend();
    registerIpc();
    Menu.setApplicationMenu(buildMenu());
    createWindow();
    createTray();
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  })
  .catch((error: unknown) => {
    console.error(`Kairo Desktop could not start: ${(error as Error).message}`);
    app.quit();
  });

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
/** Rejects when `work` takes longer than `ms`, so a stuck peer cannot hold the app open. */
const within = <T>(work: Promise<T>, ms: number): Promise<T> =>
  Promise.race([
    work,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("The backend did not answer in time.")), ms),
    ),
  ]);
let backendShutdownComplete = false;
let backendShutdownStarted = false;
app.on("before-quit", (event) => {
  quitting = true;
  if (backendShutdownComplete) return;
  if (useDaemon && !hosts.has(LOCAL_HOST_ID) && stopEverything) {
    // Mid-reconnect there is no connection to ask the daemon over, but the person asked for
    // everything to stop, so the daemon the lock names is stopped directly.
    event.preventDefault();
    if (backendShutdownStarted) return;
    backendShutdownStarted = true;
    void (async () => {
      try {
        const directory = await ensureStateDir();
        await stopDaemonProcess(directory, join(appRoot, "out/main/daemon.js"));
      } catch (error) {
        console.error(`Kairo daemon stop failed: ${(error as Error).message}`);
      } finally {
        backendShutdownComplete = true;
        app.quit();
      }
    })();
    return;
  }
  if (useDaemon ? !hosts.has(LOCAL_HOST_ID) : !backend) return;
  event.preventDefault();
  if (backendShutdownStarted) return;
  backendShutdownStarted = true;
  void (async () => {
    try {
      if (!useDaemon) return await request("shutdown");
      // The daemon keeps agents and terminals running after the app quits. It stops only when
      // nothing is running (or the user chose to stop everything), so no work is left unseen.
      // A daemon that does not answer (frozen, say) must not keep the app from quitting.
      const status = await within(request<{ busy: boolean }>("daemon:status"), 3_000).catch(
        () => undefined,
      );
      if (!status?.busy || stopEverything) {
        try {
          await within(request("shutdown"), 5_000);
        } catch (error) {
          // With no answer, "stop everything" falls back to ending the daemon's process.
          if (!stopEverything) throw error;
          await stopDaemonProcess(await ensureStateDir(), join(appRoot, "out/main/daemon.js"));
        }
      }
    } catch (error) {
      console.error(`Kairo runtime shutdown failed: ${(error as Error).message}`);
    } finally {
      backendShutdownComplete = true;
      if (useDaemon) hosts.closeAll();
      else backend?.stdin.end();
      app.quit();
    }
  })();
});

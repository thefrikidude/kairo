import { UsageChip } from "./usage-chip.js";
import { ModelPicker } from "./model-picker.js";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Folder, FolderOpen, Map as MapIcon, Shield, ShieldCheck } from "lucide-react";
import { Button } from "./components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./components/ui/dropdown-menu.js";
import { Composer } from "./components/composer.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./components/ui/select.js";
import { cn } from "./lib/utils.js";
import type {
  ChatCommand,
  ChatConfigOption,
  ChatEvent,
  ChatLive,
  ChatTask,
  ChatThread,
} from "../../shared/api.js";
import type { StartOptions } from "./new-session.js";
import { ActivityRow } from "./chat-activity.js";
import { toRows } from "./chat-activity-model.js";

const taskLabel: Record<ChatTask["status"], string> = {
  queued: "Queued",
  running: "Working",
  waiting: "Needs you",
  completed: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
  interrupted: "Interrupted",
};

const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

type Message = {
  id: string;
  role: ChatEvent["kind"];
  text: string;
  tool?: ChatEvent["tool"];
};
type Thread = {
  agentId?: string;
  messages: Message[];
  live?: ChatLive;
  config?: ChatConfigOption[];
  commands?: ChatCommand[];
  tasks?: ChatTask[];
};

const toThread = (value: ChatThread): Thread => ({
  agentId: value.agentId,
  live: value.live,
  config: value.config,
  commands: value.commands,
  tasks: value.tasks,
  messages: value.events.map((event) => ({
    id: event.id,
    role: event.kind,
    text: event.text,
    tool: event.tool,
  })),
});

/** What Kairo says when a message cannot reach an agent yet. */
const undelivered = (agentName?: string) =>
  agentName
    ? `${agentName} is selected, but Kairo is not connected to agents yet, so this message was not delivered.`
    : "Install an agent CLI to chat. Kairo will list it here once it is found.";

/** Sends a chat's first message, as if it had been typed there. The backend saves it and replies. */
export async function seedThread(
  chatId: string,
  agentId: string,
  text: string,
  _agentName?: string,
): Promise<void> {
  try {
    await window.kairo.sendChat(chatId, text, agentId);
  } catch {
    /* the chat opens empty if the message cannot be sent */
  }
}

/**
 * The Kairo chat view. The agent picker lists real agents; Kairo itself is the layer between
 * this UI and whichever agent is selected. Transport to agents (ACP) and hand-off between
 * them (A2A) plug in where messages are sent and where the agent is switched.
 */
export type Recent = { id: string; title: string; detail: string };

export function HomeScreen({
  pending = false,
  chatId,
  location,
  agents = [],
  recents = [],
  onOpenRecent,
  onShowBackground,
  onOpenProject,
  onNewChat,
  projects = [],
  onStart,
}: {
  pending?: boolean;
  /** The workspace whose saved history this shows; without one the thread only lives on screen. */
  chatId?: string;
  /** Where this chat lives, for example "This computer" or a project name. */
  location?: string;
  agents?: { id: string; name: string }[];
  /** Sessions to pick up again, shown under the empty chat's composer. */
  recents?: Recent[];
  onOpenRecent?(id: string): void;
  /** Opens the panel that follows commands the agent left running in the background. */
  onShowBackground?(): void;
  onOpenProject?(): void;
  onNewChat?(): void;
  /** Projects offered in the folder menu. */
  projects?: string[];
  /** Starts a session inside the chosen project with the typed message. */
  onStart?(options: StartOptions): void;
}): React.JSX.Element {
  const [project, setProject] = useState<string>();
  const [picked, setPicked] = useState<string[]>([]);
  const [starting, setStarting] = useState(false);
  const [sendError, setSendError] = useState("");
  const known = [...picked.filter((path) => !projects.includes(path)), ...projects];
  const [thread, setThread] = useState<Thread>({ messages: [] });
  const rows = useMemo(() => toRows(thread.messages), [thread.messages]);
  const [text, setText] = useState("");
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let disposed = false;
    setThread({ messages: [] });
    if (chatId)
      void window.kairo
        .chatThread(chatId)
        .then((value) => !disposed && setThread(toThread(value)))
        .catch(() => {});
    return () => {
      disposed = true;
    };
  }, [chatId]);
  useEffect(() => {
    if (!chatId) return;
    // The agent's reply and any question it asks arrive while the chat is open; reread on change.
    return window.kairo.onChatChanged((id) => {
      if (id === chatId)
        void window.kairo
          .chatThread(chatId)
          .then((value) => setThread(toThread(value)))
          .catch(() => {});
    });
  }, [chatId]);
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: "end" });
  }, [thread.messages.length, thread.live?.text, thread.live?.permission?.id]);

  const last = localStorage.getItem("kairo-last-agent");
  const agent =
    agents.find((item) => item.id === thread.agentId) ??
    agents.find((item) => item.id === last) ??
    agents[0];
  // Start the agent in the background once a chat is open, so its model list is there to pick from.
  useEffect(() => {
    if (chatId && agent?.id) void window.kairo.prepareChat(chatId, agent.id).catch(() => {});
  }, [chatId, agent?.id]);
  // Typing "/" at the start offers the agent's slash commands; picking one fills it in.
  const [menuClosed, setMenuClosed] = useState(false);
  useEffect(() => {
    setMenuClosed(false);
  }, [text]);
  const slash = /^\/(\S*)$/.exec(text);
  const commandItems =
    chatId && slash && !menuClosed
      ? (thread.commands ?? [])
          .filter((command) => command.name.toLowerCase().startsWith(slash[1]!.toLowerCase()))
          .slice(0, 60)
          .map((command) => ({
            id: command.name,
            label: `/${command.name}`,
            detail: [command.hint && `<${command.hint}>`, command.description]
              .filter(Boolean)
              .join("  "),
          }))
      : [];
  // The agent's own settings worth switching mid-chat: permission mode, and model with its effort.
  const settings = (category: string) =>
    thread.config?.filter((item) => item.category === category);
  const modes = settings("mode") ?? [];
  const model = settings("model")?.[0];
  const effort = settings("thought_level")?.[0];
  const changeSetting = (id: string, value: string) => {
    if (!chatId) return;
    setSendError("");
    void window.kairo
      .setChatConfig(chatId, id, value)
      .catch((cause: unknown) =>
        setSendError(cause instanceof Error ? cause.message : String(cause)),
      );
  };
  /** Saves new messages (and the selected agent) with the backend, then shows what it stored. */
  const append = (events: Omit<ChatEvent, "id" | "createdAt">[], agentId?: string) => {
    if (!chatId) {
      setThread((current) => ({
        agentId: agentId ?? current.agentId,
        messages: [
          ...current.messages,
          ...events.map((event) => ({
            id: crypto.randomUUID(),
            role: event.kind,
            text: event.text,
          })),
        ],
      }));
      return;
    }
    void window.kairo
      .appendChat(chatId, events, agentId)
      .then((value) => setThread(toThread(value)))
      .catch(() => {});
  };

  const choose = (id: string) => {
    const next = agents.find((item) => item.id === id);
    if (!next || next.id === agent?.id) return;
    try {
      localStorage.setItem("kairo-last-agent", next.id);
    } catch {
      /* remembering the choice is optional */
    }
    append(
      thread.messages.length ? [{ kind: "switch", text: `Switched to ${next.name}` }] : [],
      next.id,
    );
  };
  const chooseFolder = () =>
    void window.kairo.pickWorkspace().then((path) => {
      if (!path) return;
      setPicked((all) => (all.includes(path) ? all : [path, ...all]));
      setProject(path);
    });
  const submit = () => {
    const body = text.trim();
    if (!body) return;
    if (project && onStart && agent) {
      if (starting) return;
      setStarting(true);
      void window.kairo
        .projectRefs(project)
        .catch(() => undefined)
        .then((refs) => {
          onStart({
            project,
            mode: refs?.git ? "worktree" : "folder",
            baseRef: refs?.defaultRef ?? "",
            agentId: agent.id,
            text: body,
          });
          setText("");
        })
        .finally(() => setStarting(false));
      return;
    }
    if (chatId) {
      setSendError("");
      setText("");
      void window.kairo
        .sendChat(chatId, body, agent?.id)
        .catch((cause: unknown) => {
          setText(body);
          setSendError(cause instanceof Error ? cause.message : String(cause));
        })
        .finally(() =>
          window.kairo
            .chatThread(chatId)
            .then((value) => setThread(toThread(value)))
            .catch(() => {}),
        );
      return;
    }
    append(
      [
        { kind: "user", text: body },
        { kind: "notice", text: undelivered(agent?.name) },
      ],
      agent?.id,
    );
    setText("");
  };

  const composer = (
    <Composer
      value={text}
      onChange={setText}
      onSubmit={submit}
      label="Message"
      placeholder={agent ? `Message ${agent.name}…` : "Install an agent to start chatting"}
      // While the agent waits on a question, the next message is the answer.
      canSend={!!text.trim() && !starting && (!thread.live?.busy || !!thread.live?.question)}
      menu={{
        label: "Commands",
        items: commandItems,
        onPick: (id) => setText(`/${id} `),
        onDismiss: () => setMenuClosed(true),
      }}
      onStop={
        chatId && thread.live?.busy && !thread.live.question
          ? () => void window.kairo.cancelChat(chatId)
          : undefined
      }
      leading={
        <>
          {location && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 gap-1.5 rounded-lg px-2 text-[13px] font-normal text-muted-foreground hover:text-foreground"
                  title="Choose folder"
                  aria-label="Location"
                >
                  <Folder className="size-3.5" />
                  <span className="max-w-44 truncate">
                    {project
                      ? folderName(project)
                      : location === "This computer"
                        ? "Choose folder"
                        : location}
                  </span>
                  <ChevronDown className="size-3.5 opacity-70" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="min-w-56">
                {known.map((path) => (
                  <DropdownMenuItem key={path} onSelect={() => setProject(path)}>
                    <Folder className="mr-2 size-4 text-muted-foreground" />
                    <span className="truncate">{folderName(path)}</span>
                  </DropdownMenuItem>
                ))}
                {known.length > 0 && <DropdownMenuSeparator />}
                <DropdownMenuItem onSelect={chooseFolder}>
                  <FolderOpen className="mr-2 size-4 text-muted-foreground" />
                  Choose folder…
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {chatId &&
            modes.map((option) => {
              const ModeIcon =
                option.current === "plan"
                  ? MapIcon
                  : option.current === "auto" || option.current === "acceptEdits"
                    ? ShieldCheck
                    : Shield;
              return (
                <Select
                  key={option.id}
                  value={option.current}
                  disabled={!!thread.live?.busy}
                  onValueChange={(value) => changeSetting(option.id, value)}
                >
                  <SelectTrigger
                    aria-label={option.name}
                    className="h-7 max-w-44 gap-1.5 border-0 px-2 text-[13px] font-normal text-muted-foreground hover:text-foreground [&>svg:last-child]:size-3.5 [&>svg:last-child]:opacity-70"
                  >
                    <ModeIcon className="size-3.5 shrink-0" aria-hidden="true" />
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {option.values.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              );
            })}
        </>
      }
      trailing={
        <>
          <UsageChip agentId={agent?.id} agentName={agent?.name ?? ""} />
          <ModelPicker
            agents={agents}
            agentId={agent?.id}
            onAgent={choose}
            agentDisabled={pending || !agents.length}
            model={chatId ? model : undefined}
            effort={chatId ? effort : undefined}
            disabled={!!thread.live?.busy}
            onChange={changeSetting}
          />
        </>
      }
    />
  );

  if (thread.messages.length || thread.live?.busy)
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {/* The scrolling part spans the window, so its scrollbar sits at the window's edge; the
            conversation inside it stays in a centred column. */}
        <div className="min-h-0 flex-1 overflow-auto" role="log" aria-label="Conversation">
          <div className="mx-auto flex w-full max-w-[740px] flex-col gap-4 px-6 pt-8 pb-3">
            {rows.map((row) =>
              row.kind === "message" ? (
                <p
                  key={row.message.id}
                  className={cn(
                    "m-0 break-words whitespace-pre-wrap text-[15px] leading-7",
                    row.message.role === "user" &&
                      "max-w-[80%] self-end rounded-2xl bg-message px-4 py-2.5",
                    (row.message.role === "notice" || row.message.role === "permission") &&
                      "text-sm text-muted-foreground",
                    row.message.role === "switch" &&
                      "self-center rounded-full border border-border px-3 py-0.5 text-xs text-muted-foreground",
                  )}
                >
                  {row.message.text}
                </p>
              ) : (
                <ActivityRow key={row.id} row={row} onShowBackground={onShowBackground} />
              ),
            )}
            {thread.tasks && thread.tasks.length > 0 && (
              <div className="flex flex-col gap-2" role="list" aria-label="Tasks">
                {thread.tasks.map((task) => (
                  <div
                    key={task.id}
                    role="listitem"
                    className="flex flex-col gap-2 rounded-2xl border border-border bg-card px-4 py-3"
                  >
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-sm font-medium">
                        {task.title}
                      </span>
                      {task.role && (
                        <span className="shrink-0 rounded-full border border-border px-2 py-0.5 text-[11px] text-muted-foreground">
                          {task.role}
                        </span>
                      )}
                      <span
                        className={cn(
                          "shrink-0 text-xs text-muted-foreground",
                          task.status === "waiting" && "text-warning",
                          task.status === "completed" && "text-positive",
                          task.status === "failed" && "text-destructive",
                        )}
                      >
                        {taskLabel[task.status]}
                      </span>
                      {(task.status === "queued" ||
                        task.status === "running" ||
                        task.status === "waiting") && (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-6 px-2 text-xs text-muted-foreground hover:text-destructive"
                          onClick={() => void window.kairo.cancelChat(task.childChatId)}
                        >
                          Stop
                        </Button>
                      )}
                      {onOpenRecent && (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-6 px-2 text-xs"
                          onClick={() => onOpenRecent(task.childChatId)}
                        >
                          Open
                        </Button>
                      )}
                    </div>
                    {task.summary && (
                      <p className="m-0 line-clamp-3 text-sm whitespace-pre-wrap text-muted-foreground">
                        {task.summary}
                      </p>
                    )}
                    {task.pending && (
                      <div
                        className="flex flex-col gap-2"
                        role="group"
                        aria-label="Approval needed"
                      >
                        <span className="text-sm">{task.pending.title}</span>
                        <div className="flex flex-wrap gap-2">
                          {task.pending.options.map((option) => (
                            <Button
                              key={option.id}
                              size="sm"
                              variant={option.kind.startsWith("allow") ? "default" : "outline"}
                              onClick={() =>
                                void window.kairo.answerChat(
                                  task.childChatId,
                                  task.pending!.id,
                                  option.id,
                                )
                              }
                            >
                              {option.name}
                            </Button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
            {thread.live?.text && (
              <p className="m-0 break-words whitespace-pre-wrap text-[15px] leading-7">
                {thread.live.text}
              </p>
            )}
            {thread.live?.permission && (
              <div
                className="flex flex-col gap-3 self-start rounded-2xl border border-border bg-card px-4 py-3"
                role="group"
                aria-label="Permission request"
              >
                <span className="text-sm">{thread.live.permission.title}</span>
                <div className="flex flex-wrap gap-2">
                  {thread.live.permission.options.map((option) => (
                    <Button
                      key={option.id}
                      size="sm"
                      variant={option.kind.startsWith("allow") ? "default" : "outline"}
                      onClick={() =>
                        chatId &&
                        void window.kairo.answerChat(chatId, thread.live!.permission!.id, option.id)
                      }
                    >
                      {option.name}
                    </Button>
                  ))}
                </div>
              </div>
            )}
            {thread.live?.question && (
              <div
                className="flex flex-col gap-3 self-start rounded-2xl border border-border bg-card px-4 py-3"
                role="group"
                aria-label="Question from the agent"
              >
                <span className="text-sm">{thread.live.question.text}</span>
                {thread.live.question.options?.length ? (
                  <div className="flex flex-wrap gap-2">
                    {thread.live.question.options.map((option) => (
                      <Button
                        key={option}
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          chatId && void window.kairo.sendChat(chatId, option, agent?.id)
                        }
                      >
                        {option}
                      </Button>
                    ))}
                  </div>
                ) : (
                  <span className="text-xs text-muted-foreground">Type your answer below.</span>
                )}
              </div>
            )}
            {thread.live?.busy &&
              !thread.live.text &&
              !thread.live.permission &&
              !thread.live.question && (
                <p className="m-0 text-sm text-muted-foreground">
                  {thread.live.starting
                    ? "Starting the agent. The first time can take a minute or two while it is set up…"
                    : "Working…"}
                </p>
              )}
            {sendError && (
              <p role="alert" className="m-0 text-sm text-destructive">
                {sendError}
              </p>
            )}
            <div ref={end} />
          </div>
        </div>
        <div className="mx-auto w-full max-w-[740px] px-6 pt-2 pb-5">{composer}</div>
      </div>
    );

  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-auto px-6 py-10">
      <div className="flex w-full max-w-[680px] flex-col gap-7">
        <div className="flex flex-col gap-1.5 px-1">
          <h1 className="m-0 text-[28px] font-normal tracking-tight text-foreground">
            What should we work on?
          </h1>
        </div>
        {composer}
        {recents.length > 0 && (
          <div className="flex flex-col gap-0.5">
            <span className="px-3 pb-1 text-xs text-muted-foreground">Recent</span>
            {recents.map((item) => (
              <button
                key={item.id}
                type="button"
                className="flex items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm hover:bg-accent"
                onClick={() => onOpenRecent?.(item.id)}
              >
                <span className="min-w-0 flex-1 truncate">{item.title}</span>
                <span className="shrink-0 text-xs text-muted-foreground">{item.detail}</span>
              </button>
            ))}
          </div>
        )}
        {onNewChat && !location && (
          <Button disabled={pending} onClick={onNewChat} className="self-start">
            New chat on this computer
          </Button>
        )}
        {onOpenProject && !location && (
          <button
            type="button"
            disabled={pending}
            className="flex items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={onOpenProject}
          >
            <FolderOpen className="size-4" />
            Open a folder
          </button>
        )}
      </div>
    </div>
  );
}

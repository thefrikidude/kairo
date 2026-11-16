import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CircleHelp, CircleX, Clock, Loader2, Search, TriangleAlert, Circle } from "lucide-react";
import type { AgentState, AgentStatus, TaskWorkspace } from "../../shared/api.js";
import type { WorkspaceTerminal } from "../../../../domain/workspace-terminal.js";
import { Button } from "./components/ui/button.js";
import { cn } from "./lib/utils.js";
import {
  ago,
  countByState,
  defaultTab,
  itemsFor,
  matchesQuery,
  summarise,
  tabLabel,
  tabOrder,
  terminalStatuses,
  throttledRefresh,
} from "./agent-status-model.js";

/** Colour and icon for each state; the same ones the pill, tabs and rows use. */
const look: Record<AgentState, { text: string; chip: string; icon: React.ReactNode }> = {
  needs_you: {
    text: "text-warning",
    chip: "border-warning/40 bg-warning/10 text-warning",
    icon: <TriangleAlert className="size-4" />,
  },
  failed: {
    text: "text-destructive",
    chip: "border-destructive/40 bg-destructive/10 text-destructive",
    icon: <CircleX className="size-4" />,
  },
  working: {
    text: "text-positive",
    chip: "border-positive/40 bg-positive/10 text-positive",
    icon: <Loader2 className="size-4 animate-spin" />,
  },
  stalled: {
    text: "text-orange-400",
    chip: "border-orange-400/40 bg-orange-400/10 text-orange-400",
    icon: <Clock className="size-4" />,
  },
  idle: {
    text: "text-muted-foreground",
    chip: "border-border bg-transparent text-muted-foreground",
    icon: <Circle className="size-4" />,
  },
};

/** Everything the popover lists: chats from the backend, plus agents running in terminals. */
export function useAgentStatus(
  workspaces: TaskWorkspace[],
  terminals: WorkspaceTerminal[],
): AgentStatus[] {
  const [chats, setChats] = useState<AgentStatus[]>([]);
  useEffect(() => {
    // One refresher per mount. React in development mounts, unmounts and mounts again; state kept
    // outside the effect would survive that and leave the second mount thinking a look is pending.
    const look = throttledRefresh(() => {
      void Promise.resolve()
        .then(() => window.kairo.chatOverview())
        .then(setChats)
        // Kept in the console so a stale app (one built before this call existed) is easy to spot.
        .catch((error: unknown) => console.warn("Kairo: agent status is unavailable.", error));
    }, 300);
    look.refresh();
    const offChat = window.kairo.onChatChanged(look.refresh);
    const offSessions = window.kairo.onSessionsChanged(look.refresh);
    // A stall is the absence of change, so look again now and then.
    const every = setInterval(look.refresh, 10_000);
    window.addEventListener("focus", look.refresh);
    return () => {
      offChat();
      offSessions();
      clearInterval(every);
      window.removeEventListener("focus", look.refresh);
      look.stop();
    };
  }, []);

  const seen = useRef(new Map<string, { state: AgentState; at: number }>());
  const inTerminals = useMemo(() => {
    const items = terminalStatuses(workspaces, terminals, () => 0);
    for (const item of items) {
      const before = seen.current.get(item.id);
      const at = before?.state === item.state ? before.at : Date.now();
      seen.current.set(item.id, { state: item.state, at });
      item.since = at;
    }
    return items;
  }, [workspaces, terminals]);
  return useMemo(() => [...chats, ...inTerminals], [chats, inTerminals]);
}

/** The pill in the top bar and the small popover it opens: one tab per state, each scrollable. */
export function AgentStatusMenu({
  items,
  agentName,
  onOpen,
}: {
  items: AgentStatus[];
  agentName(id: string | undefined): string | undefined;
  onOpen(workspaceId: string): void;
}): React.JSX.Element | null {
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState<AgentState>();
  const [query, setQuery] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  // The pill always counts everyone; the tabs count only what matches the search.
  const summary = useMemo(() => summarise(countByState(items)), [items]);
  const visible = useMemo(
    () =>
      query.trim()
        ? items.filter((item) => matchesQuery(item, query, agentName(item.agentId)))
        : items,
    [items, query, agentName],
  );
  const counts = useMemo(() => countByState(visible), [visible]);
  const tab = chosen ?? defaultTab(counts);

  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const every = setInterval(() => setNow(Date.now()), 30_000);
    const away = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!panel.current?.contains(target) && !trigger.current?.contains(target)) setOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", key);
    return () => {
      clearInterval(every);
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", key);
    };
  }, [open]);

  if (summary.tone === "none") return null;
  const rows = itemsFor(visible, tab);
  const tone = look[summary.tone];
  return (
    <>
      <button
        ref={trigger}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Agent status: ${summary.label}`}
        title="Agent status"
        className={cn(
          "mr-1 flex h-7 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors hover:brightness-125",
          tone.chip,
        )}
        onClick={() => {
          setChosen(undefined);
          setQuery("");
          setOpen((value) => !value);
        }}
      >
        {tone.icon}
        {summary.label}
      </button>
      {open &&
        createPortal(
          <div
            ref={panel}
            role="dialog"
            aria-label="Agent status"
            style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
            className="fixed top-[50px] right-3 z-[70] flex h-[min(480px,calc(100vh-72px))] w-[392px] flex-col overflow-hidden rounded-2xl border border-border bg-popover text-popover-foreground shadow-[0_12px_40px_rgb(0_0_0/0.45)]"
          >
            <div className="relative shrink-0 px-2.5 pt-2.5">
              <Search
                className="pointer-events-none absolute top-1/2 left-5 mt-1 size-3.5 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <input
                autoFocus
                type="search"
                aria-label="Search agents"
                placeholder="Search agents"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  // Show the first tab that has a match instead of an empty one.
                  setChosen(undefined);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && query) {
                    // The first Escape clears the search; the next one closes the popover.
                    event.stopPropagation();
                    setQuery("");
                    setChosen(undefined);
                  } else if (event.key === "Enter" && rows[0]) {
                    setOpen(false);
                    onOpen(rows[0].id);
                  }
                }}
                className="h-8 w-full rounded-lg border border-border bg-transparent pr-2.5 pl-8 text-sm outline-none placeholder:text-muted-foreground focus:border-muted-foreground/50 [&::-webkit-search-cancel-button]:hidden"
              />
            </div>
            <div
              role="tablist"
              aria-label="Agent states"
              className="flex shrink-0 border-b border-border px-1.5 pt-1.5"
            >
              {tabOrder.map((state) => (
                <button
                  key={state}
                  type="button"
                  role="tab"
                  aria-selected={state === tab}
                  tabIndex={state === tab ? 0 : -1}
                  className={cn(
                    "relative flex items-baseline gap-1 rounded-t-md px-2 py-2 text-xs transition-colors",
                    state === tab
                      ? "text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                    counts[state] === 0 && state !== tab && "opacity-45",
                  )}
                  onClick={() => setChosen(state)}
                  onKeyDown={(event) => {
                    const step =
                      event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
                    if (!step) return;
                    event.preventDefault();
                    const next =
                      tabOrder[
                        (tabOrder.indexOf(state) + step + tabOrder.length) % tabOrder.length
                      ]!;
                    setChosen(next);
                    (
                      event.currentTarget.parentElement?.querySelector(
                        `[data-tab="${next}"]`,
                      ) as HTMLElement | null
                    )?.focus();
                  }}
                  data-tab={state}
                >
                  <span
                    className={cn(
                      "font-semibold tabular-nums",
                      counts[state] > 0 && look[state].text,
                    )}
                  >
                    {counts[state]}
                  </span>
                  {tabLabel[state]}
                  {state === tab && (
                    <span
                      className={cn(
                        "absolute inset-x-2 -bottom-px h-0.5 rounded-full bg-current",
                        look[state].text,
                      )}
                    />
                  )}
                </button>
              ))}
            </div>
            <div
              role="tabpanel"
              aria-label={tabLabel[tab]}
              className="min-h-0 flex-1 overflow-y-auto p-1.5"
            >
              {rows.length === 0 && (
                <p className="m-0 px-3 py-8 text-center text-sm text-muted-foreground">
                  {tab === "needs_you"
                    ? "Nothing needs you right now."
                    : `No agents in this state.`}
                </p>
              )}
              {rows.slice(0, 300).map((row) => (
                <Row
                  key={`${row.source}:${row.id}`}
                  row={row}
                  now={now}
                  agentName={agentName}
                  onOpen={() => {
                    setOpen(false);
                    onOpen(row.id);
                  }}
                />
              ))}
              {rows.length > 300 && (
                <p className="m-0 px-3 py-2 text-center text-xs text-muted-foreground">
                  Showing the first 300 of {rows.length}.
                </p>
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

function Row({
  row,
  now,
  agentName,
  onOpen,
}: {
  row: AgentStatus;
  now: number;
  agentName(id: string | undefined): string | undefined;
  onOpen(): void;
}): React.JSX.Element {
  const [reply, setReply] = useState("");
  const style = look[row.state];
  const chat = row.source === "chat";
  const who = [row.project, chat ? agentName(row.agentId) : undefined].filter(Boolean).join(" · ");
  return (
    <div className="rounded-xl px-2.5 py-2 hover:bg-accent/60">
      <button type="button" className="flex w-full items-start gap-2.5 text-left" onClick={onOpen}>
        <span className={cn("mt-0.5 shrink-0", style.text)}>
          {row.question ? <CircleHelp className="size-4" /> : style.icon}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className="min-w-0 flex-1 truncate text-sm font-medium">{row.title}</span>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {ago(row.since, now)}
            </span>
          </span>
          {who && <span className="block truncate text-xs text-muted-foreground">{who}</span>}
          {row.detail && (
            <span className="mt-0.5 block line-clamp-2 text-xs break-words text-foreground/80">
              {row.detail}
            </span>
          )}
          {row.inferred && (
            <span
              className="mt-0.5 block text-[11px] text-muted-foreground"
              title="This agent runs in a terminal, so its state is guessed from its output."
            >
              guessed from terminal output
            </span>
          )}
        </span>
      </button>
      {chat &&
        (row.approval || row.question || row.state === "working" || row.state === "stalled") && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5 pl-[26px]">
            {row.approval?.options.map((option) => (
              <Button
                key={option.id}
                size="sm"
                className="h-7 px-2.5 text-xs"
                variant={option.kind.startsWith("allow") ? "default" : "outline"}
                onClick={() => void window.kairo.answerChat(row.id, row.approval!.id, option.id)}
              >
                {option.name}
              </Button>
            ))}
            {row.question?.options?.map((option) => (
              <Button
                key={option}
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs"
                onClick={() => void window.kairo.sendChat(row.id, option, row.agentId)}
              >
                {option}
              </Button>
            ))}
            {row.question && (
              <input
                aria-label="Reply"
                placeholder="Reply…"
                value={reply}
                onChange={(event) => setReply(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && reply.trim()) {
                    void window.kairo.sendChat(row.id, reply.trim(), row.agentId);
                    setReply("");
                  }
                }}
                className="h-7 min-w-0 flex-1 rounded-md border border-border bg-transparent px-2 text-xs outline-none focus:border-muted-foreground/50"
              />
            )}
            {(row.state === "working" || row.state === "stalled") && (
              <Button
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs"
                onClick={() => void window.kairo.cancelChat(row.id)}
              >
                Stop
              </Button>
            )}
          </div>
        )}
    </div>
  );
}

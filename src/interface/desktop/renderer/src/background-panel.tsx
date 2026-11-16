import React, { useEffect, useMemo, useState } from "react";
import { Check, ChevronRight, Loader2, X } from "lucide-react";
import type { ChatToolCall } from "../../shared/api.js";
import { PanelClose } from "./panel-close.js";
import { cn } from "./lib/utils.js";
import { Command, useNow } from "./chat-activity.js";
import { throttledRefresh } from "./agent-status-model.js";
import { elapsed } from "./chat-activity-model.js";

const running = (call: ChatToolCall) => !call.endedAt;

/** The commands this chat's agent left running in the background, newest first. */
function useBackgroundTasks(workspaceId: string): ChatToolCall[] {
  const [calls, setCalls] = useState<ChatToolCall[]>([]);
  useEffect(() => {
    let disposed = false;
    // One look at once and then at most every 300 ms, as the chat view does.
    const look = throttledRefresh(() => {
      void window.kairo
        .chatThread(workspaceId)
        .then((thread) => {
          if (disposed) return;
          setCalls(
            thread.events
              .map((event) => event.tool)
              .filter((tool): tool is ChatToolCall => !!tool?.background)
              .sort((a, b) => b.startedAt - a.startedAt),
          );
        })
        .catch(() => {});
    }, 300);
    look.refresh();
    const off = window.kairo.onChatChanged((id) => id === workspaceId && look.refresh());
    return () => {
      disposed = true;
      off();
      look.stop();
    };
  }, [workspaceId]);
  return calls;
}

/** The command's output so far; a running command's output file is read again every 2 seconds. */
function useOutput(workspaceId: string, call: ChatToolCall, open: boolean): string | undefined {
  const [text, setText] = useState<string>();
  const live = running(call);
  useEffect(() => {
    if (!open) return;
    let disposed = false;
    const read = () =>
      void window.kairo
        .backgroundOutput(workspaceId, call.id)
        .then((value) => !disposed && setText(value))
        .catch(() => {});
    read();
    // A finished command is read once more, because its last lines may have come after the last look.
    const every = live ? setInterval(read, 2000) : undefined;
    return () => {
      disposed = true;
      clearInterval(every);
    };
  }, [workspaceId, call.id, open, live, call.endedAt]);
  return text;
}

function Task({
  workspaceId,
  call,
  now,
}: {
  workspaceId: string;
  call: ChatToolCall;
  now: number;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const output = useOutput(workspaceId, call, open);
  const failed = call.endedAt !== undefined && call.exitCode !== undefined && call.exitCode !== 0;
  const label = call.description ?? call.command ?? call.title ?? "Background command";
  // Falls back to what the agent said when it started the command, if the file cannot be read.
  const shown = (output || call.output || "").replace(/^```\w*\n?|\n?```$/g, "");
  return (
    <div className="rounded-xl border border-border bg-card/40">
      <button
        type="button"
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm hover:bg-accent/40"
        onClick={() => setOpen((value) => !value)}
      >
        <ChevronRight
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-90",
          )}
          aria-hidden="true"
        />
        {running(call) ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin text-positive" aria-label="Running" />
        ) : failed ? (
          <X className="size-3.5 shrink-0 text-destructive" aria-label="Failed" />
        ) : (
          <Check className="size-3.5 shrink-0 text-muted-foreground" aria-label="Finished" />
        )}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
          {elapsed({ ...call, finishedAt: call.endedAt }, now)}
        </span>
      </button>
      {open && (
        <div className="flex flex-col gap-2 border-t border-border px-3 py-3">
          {call.command && <Command command={call.command} />}
          {shown ? (
            <pre className="m-0 max-h-72 overflow-auto font-mono text-[13px] leading-6 whitespace-pre-wrap break-words text-muted-foreground">
              {shown}
            </pre>
          ) : (
            <p className="m-0 text-xs text-muted-foreground">No output yet.</p>
          )}
          {call.endedAt !== undefined && (
            <p className="m-0 text-xs text-muted-foreground">
              {call.exitCode === undefined
                ? "Stopped following it when it ended."
                : `Exited with code ${call.exitCode}.`}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/** The right-hand panel for commands an agent left running in the background. */
export default function BackgroundPanel({
  workspaceId,
  onClose,
}: {
  workspaceId: string;
  onClose(): void;
}): React.JSX.Element {
  const calls = useBackgroundTasks(workspaceId);
  const active = useMemo(() => calls.filter(running), [calls]);
  const finished = useMemo(() => calls.filter((call) => !running(call)), [calls]);
  const [showFinished, setShowFinished] = useState(true);
  const now = useNow(active.length > 0);
  return (
    <div className="flex min-h-0 flex-1 flex-col" role="region" aria-label="Background tasks">
      <div className="flex shrink-0 items-center gap-2 px-4 py-3">
        <h2 className="m-0 flex-1 text-sm font-medium">Background tasks</h2>
        <PanelClose onClose={onClose} />
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-3 pb-4">
        {calls.length === 0 && (
          <p className="m-0 px-1 py-6 text-center text-sm text-muted-foreground">
            Nothing is running in the background. Commands an agent starts in the background show up
            here.
          </p>
        )}
        {active.length > 0 && (
          <section className="flex flex-col gap-2" aria-label="Running">
            <h3 className="m-0 px-1 text-xs font-medium text-muted-foreground">
              Running {active.length}
            </h3>
            {active.map((call) => (
              <Task key={call.id} workspaceId={workspaceId} call={call} now={now} />
            ))}
          </section>
        )}
        {finished.length > 0 && (
          <section className="flex flex-col gap-2" aria-label="Finished">
            <button
              type="button"
              aria-expanded={showFinished}
              className="flex w-fit items-center gap-1.5 px-1 text-xs font-medium text-muted-foreground hover:text-foreground"
              onClick={() => setShowFinished((value) => !value)}
            >
              <ChevronRight
                className={cn("size-3.5 transition-transform", showFinished && "rotate-90")}
                aria-hidden="true"
              />
              Finished {finished.length}
            </button>
            {showFinished &&
              finished.map((call) => (
                <Task key={call.id} workspaceId={workspaceId} call={call} now={now} />
              ))}
          </section>
        )}
      </div>
    </div>
  );
}

import React, { useEffect, useState } from "react";
import { Check, ChevronRight, Loader2, X } from "lucide-react";
import type { ChatToolCall } from "../../shared/api.js";
import { cn } from "./lib/utils.js";
import {
  callLabel,
  elapsed,
  isRunning,
  summarise,
  tokenizeCommand,
  toolName,
  type Row,
  type ToolItem,
} from "./chat-activity-model.js";

/** The current time, refreshed every second while `active`, so running timers tick. */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const every = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(every);
  }, [active]);
  return now;
}

const tokenColour: Record<string, string> = {
  command: "text-sky-300",
  flag: "text-muted-foreground",
  string: "text-emerald-300",
  operator: "text-muted-foreground",
  plain: "text-foreground",
};

/** A shell command on a `$` line, coloured like a terminal would. */
export function Command({ command }: { command: string }): React.JSX.Element {
  return (
    <div className="overflow-x-auto rounded-lg bg-background/60 px-3 py-2 font-mono text-[13px] leading-6 whitespace-pre-wrap break-words">
      <span className="text-muted-foreground select-none">$ </span>
      {tokenizeCommand(command).map((token, i) => (
        <span key={i} className={tokenColour[token.type]}>
          {token.text}
        </span>
      ))}
    </div>
  );
}

/** What one call did, opened out: the command or the thing it touched, then its output. */
export function ToolCard({
  item,
  now,
  nested = false,
}: {
  item: ToolItem;
  now: number;
  nested?: boolean;
}): React.JSX.Element {
  const tool: ChatToolCall | undefined = item.tool;
  return (
    <div
      className={cn(
        "flex flex-col gap-2 rounded-xl border border-border bg-card/60 px-3.5 py-3",
        nested && "bg-transparent",
      )}
    >
      <div className="flex items-baseline gap-2 text-sm">
        <span className="font-medium">{toolName(tool)}</span>
        {tool && isRunning(item) && (
          <span className="text-xs text-muted-foreground tabular-nums">{elapsed(tool, now)}</span>
        )}
        {tool?.status === "failed" && <span className="text-xs text-destructive">Failed</span>}
        {tool?.status === "interrupted" && (
          <span className="text-xs text-muted-foreground">Stopped</span>
        )}
      </div>
      {tool?.description && tool.command && (
        <p className="m-0 text-xs text-muted-foreground">{tool.description}</p>
      )}
      {tool?.command ? (
        <Command command={tool.command} />
      ) : (
        <p className="m-0 font-mono text-[13px] break-words text-muted-foreground">
          {callLabel(item)}
        </p>
      )}
      {tool?.output && (
        <pre className="m-0 max-h-72 overflow-auto rounded-lg px-1 font-mono text-[13px] leading-6 whitespace-pre-wrap break-words text-muted-foreground">
          {tool.output.replace(/^```\w*\n?|\n?```$/g, "")}
        </pre>
      )}
      {item.children.length > 0 && (
        <div className="flex flex-col gap-2 border-l border-border pl-3">
          {item.children.map((child) => (
            <ToolCard key={child.id} item={child} now={now} nested />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Tool calls that ran one after another, as one quiet line that opens in place: a spinner and a
 * timer while something is running, a count ("Ran 3 commands") once it is over.
 */
export function ActivityGroup({ items }: { items: ToolItem[] }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const summary = summarise(items);
  const now = useNow(summary.running);
  const first = items[0]?.tool;
  const single = items.length === 1;
  return (
    <div className="flex flex-col gap-2 self-stretch">
      <button
        type="button"
        aria-expanded={open}
        className={cn(
          "flex w-fit max-w-full items-center gap-2 rounded-md py-0.5 text-left text-sm transition-colors hover:text-foreground",
          summary.failed ? "text-destructive" : "text-muted-foreground",
        )}
        onClick={() => setOpen((value) => !value)}
      >
        {summary.running ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin" aria-label="Running" />
        ) : summary.failed ? (
          <X className="size-3.5 shrink-0" aria-hidden="true" />
        ) : null}
        <span className="min-w-0 truncate">{summary.label}</span>
        {summary.running && single && first && (
          <span className="shrink-0 text-xs tabular-nums">{elapsed(first, now)}</span>
        )}
        <ChevronRight
          className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")}
          aria-hidden="true"
        />
      </button>
      {open && (
        <div className="flex flex-col gap-2">
          {items.map((item) => (
            <ToolCard key={item.id} item={item} now={now} />
          ))}
        </div>
      )}
    </div>
  );
}

/** A command the agent left running: it is followed in the Background tasks panel, not here. */
export function BackgroundNote({
  item,
  onShow,
}: {
  item: ToolItem;
  onShow?(): void;
}): React.JSX.Element {
  const tool = item.tool;
  const ended = !!tool?.endedAt;
  return (
    <div className="flex items-center gap-2 text-sm text-muted-foreground">
      {ended ? (
        <Check className="size-3.5 shrink-0" aria-hidden="true" />
      ) : (
        <Loader2 className="size-3.5 shrink-0 animate-spin" aria-label="Running" />
      )}
      <span className="min-w-0 truncate">
        {ended ? "Ran in the background: " : "Running in the background: "}
        {callLabel(item)}
      </span>
      {onShow && (
        <button
          type="button"
          className="shrink-0 rounded-md px-1.5 text-xs underline-offset-2 hover:text-foreground hover:underline"
          onClick={onShow}
        >
          View
        </button>
      )}
    </div>
  );
}

/** One row of the chat that is not a plain message. */
export function ActivityRow({
  row,
  onShowBackground,
}: {
  row: Exclude<Row, { kind: "message" }>;
  onShowBackground?(): void;
}): React.JSX.Element {
  return row.kind === "tools" ? (
    <ActivityGroup items={row.items} />
  ) : (
    <BackgroundNote item={row.item} onShow={onShowBackground} />
  );
}

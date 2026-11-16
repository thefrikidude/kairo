import React, { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { AgentUsage } from "../../shared/api.js";
import { Button } from "./components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "./components/ui/dropdown-menu.js";
import { cn } from "./lib/utils.js";
import { busiest, formatPercent, resetLabel, usageLevel } from "./usage-model.js";
import { ago } from "./agent-status-model.js";

const since = (at: number) => {
  const time = ago(at, Date.now());
  return time === "now" ? "just now" : `${time} ago`;
};

/** What each agent last reported about its plan, kept current while the app is open. */
export function useAgentUsage(agentId?: string): AgentUsage | undefined {
  const [all, setAll] = useState<AgentUsage[]>([]);
  useEffect(() => {
    let disposed = false;
    const load = () =>
      void window.kairo
        .agentUsage()
        .then((value) => !disposed && setAll(value))
        .catch(() => {});
    load();
    const off = window.kairo.onUsageChanged(load);
    return () => {
      disposed = true;
      off();
    };
  }, []);
  // Looking at an agent reads its numbers again (the backend does not repeat a read too soon).
  useEffect(() => {
    if (agentId) void window.kairo.refreshAgentUsage(agentId).catch(() => {});
  }, [agentId]);
  return all.find((item) => item.agentId === agentId);
}

const bar: Record<string, string> = {
  ok: "bg-positive",
  high: "bg-warning",
  full: "bg-destructive",
};
const text: Record<string, string> = {
  ok: "text-muted-foreground",
  high: "text-warning",
  full: "text-destructive",
};

/** The selected agent's usage: its busiest limit in the composer, every limit when opened. */
export function UsageChip({
  agentId,
  agentName,
}: {
  agentId?: string;
  agentName: string;
}): React.JSX.Element | null {
  const usage = useAgentUsage(agentId);
  if (!agentId || !usage || (!usage.windows.length && !usage.error)) return null;
  const top = busiest(usage);
  const level = usageLevel(top?.usedPercent ?? 0);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className={cn("h-8 gap-1.5 px-2 text-sm tabular-nums", text[level])}
          aria-label={`${agentName} usage`}
          title={`${agentName} usage`}
        >
          {top ? (
            <>
              <span className="relative h-1 w-8 overflow-hidden rounded-full bg-border" aria-hidden>
                <span
                  className={cn("absolute inset-y-0 left-0 rounded-full", bar[level])}
                  style={{ width: `${top.usedPercent}%` }}
                />
              </span>
              {formatPercent(top.usedPercent)}
            </>
          ) : (
            "Usage"
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72 p-3">
        <div className="mb-2 flex items-baseline gap-2">
          <span className="text-sm font-medium">{agentName} usage</span>
          {usage.plan && (
            <span className="text-xs text-muted-foreground capitalize">{usage.plan} plan</span>
          )}
        </div>
        <div className="flex flex-col gap-3">
          {usage.windows.map((window) => {
            const state = usageLevel(window.usedPercent);
            return (
              <div key={window.id} className="flex flex-col gap-1">
                <div className="flex items-baseline justify-between gap-2 text-sm">
                  <span>{window.label}</span>
                  <span className={cn("tabular-nums", text[state])}>
                    {formatPercent(window.usedPercent)}
                  </span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-border">
                  <div
                    className={cn("h-full rounded-full", bar[state])}
                    style={{ width: `${window.usedPercent}%` }}
                  />
                </div>
                {resetLabel(window) && (
                  <span className="text-xs text-muted-foreground">{resetLabel(window)}</span>
                )}
              </div>
            );
          })}
        </div>
        {usage.error && (
          <p className="mt-3 mb-0 text-xs text-destructive">Could not update: {usage.error}</p>
        )}
        <div className="mt-3 flex items-center justify-between text-xs text-muted-foreground">
          <span>Updated {since(usage.updatedAt)}</span>
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded px-1 py-0.5 hover:text-foreground"
            onClick={() => void window.kairo.refreshAgentUsage(usage.agentId).catch(() => {})}
          >
            <RefreshCw className="size-3" aria-hidden="true" />
            Refresh
          </button>
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

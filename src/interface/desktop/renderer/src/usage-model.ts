import type { AgentUsage, UsageWindow } from "../../shared/api.js";

export type UsageLevel = "ok" | "high" | "full";

/** How worried to look: amber from 80%, red from 95%. */
export function usageLevel(percent: number): UsageLevel {
  return percent >= 95 ? "full" : percent >= 80 ? "high" : "ok";
}

/** The most used window, which is the one that will stop the agent first. */
export function busiest(usage?: AgentUsage): UsageWindow | undefined {
  return usage?.windows.reduce<UsageWindow | undefined>(
    (best, window) => (!best || window.usedPercent > best.usedPercent ? window : best),
    undefined,
  );
}

export const formatPercent = (percent: number) =>
  `${Number.isInteger(percent) ? percent : percent.toFixed(1)}%`;

/** When a window starts over: "resets in 3d 4h", or the agent's own words when it gave no time. */
export function resetLabel(window: UsageWindow, now = Date.now()): string | undefined {
  if (window.resetsAt === undefined) return window.resetText;
  const minutes = Math.max(0, Math.round((window.resetsAt - now) / 60_000));
  if (minutes < 1) return "resets now";
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  const span =
    days > 0
      ? `${days}d${hours ? ` ${hours}h` : ""}`
      : hours > 0
        ? `${hours}h${rest ? ` ${rest}m` : ""}`
        : `${rest}m`;
  return `resets in ${span}`;
}

import { spawn } from "node:child_process";
import type { AgentUsage, UsageWindow } from "../../domain/usage.js";

type RateWindow = {
  usedPercent?: number;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
};
type RateLimits = {
  limitId?: string | null;
  planType?: string | null;
  primary?: RateWindow | null;
  secondary?: RateWindow | null;
};

const DAY = 24 * 60;

/** A window's name from how long it is: 5 hours is a session, then weekly, then monthly. */
function labelFor(minutes: number): string {
  if (minutes >= 28 * DAY) return "Monthly";
  if (minutes >= 6 * DAY) return "Weekly";
  const hours = Math.round(minutes / 60);
  return hours > 0 ? `${hours}-hour` : "Session";
}

/** The limits Codex reports (`account/rateLimits/read`) as Kairo's usage windows. */
export function codexUsage(result: {
  rateLimits?: RateLimits | null;
  rateLimitsByLimitId?: Record<string, RateLimits | undefined> | null;
}): Pick<AgentUsage, "plan" | "windows"> {
  // The plain "codex" limit is the plan's allowance; others belong to single models.
  const limits = result.rateLimitsByLimitId?.["codex"] ?? result.rateLimits;
  const windows: UsageWindow[] = [];
  for (const [id, window] of [
    ["primary", limits?.primary],
    ["secondary", limits?.secondary],
  ] as const) {
    if (!window || typeof window.usedPercent !== "number") continue;
    windows.push({
      id,
      label: labelFor(window.windowDurationMins ?? 5 * 60),
      usedPercent: Math.min(100, Math.max(0, window.usedPercent)),
      resetsAt: window.resetsAt ? window.resetsAt * 1000 : undefined,
    });
  }
  return { plan: limits?.planType ?? undefined, windows };
}

/**
 * Asks Codex how much of its plan is used. `codex app-server` answers without a model call, so
 * this costs nothing. It is a short-lived process of its own, apart from any chat's agent.
 */
export function readCodexUsage(
  command = "codex",
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 30_000,
): Promise<AgentUsage> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, ["app-server"], { stdio: ["pipe", "pipe", "ignore"], env });
    let buffer = "";
    let nextId = 0;
    const finish = (done: () => void) => {
      clearTimeout(timer);
      child.kill();
      done();
    };
    const send = (message: Record<string, unknown>) =>
      child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    const timer = setTimeout(
      () => finish(() => reject(new Error("Codex did not answer in time."))),
      timeoutMs,
    );
    child.on("error", (error) => finish(() => reject(error)));
    child.on("exit", () => finish(() => reject(new Error("Codex stopped before answering."))));
    child.stdout!.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let message: { id?: number; result?: unknown; error?: { message?: string } };
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id === 1) {
          send({ method: "initialized" });
          send({ id: ++nextId, method: "account/rateLimits/read" });
        } else if (message.id === 2) {
          finish(() =>
            message.error
              ? reject(new Error(message.error.message ?? "Codex could not report its usage."))
              : resolve({
                  agentId: "codex",
                  ...codexUsage(message.result as Parameters<typeof codexUsage>[0]),
                  updatedAt: Date.now(),
                }),
          );
        }
      }
    });
    send({
      id: ++nextId,
      method: "initialize",
      params: { clientInfo: { name: "kairo", title: "Kairo", version: "0.1.0" } },
    });
  });
}

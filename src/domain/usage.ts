/** One limit an agent's plan has, for example the 5-hour or the weekly allowance. */
export type UsageWindow = {
  id: string;
  label: string;
  /** How much of the allowance is used, 0 to 100. */
  usedPercent: number;
  /** When the allowance starts over, in epoch milliseconds, when the agent says. */
  resetsAt?: number;
  /** The agent's own wording for the reset, when it gives text and not a time. */
  resetText?: string;
};

/** What one agent reports about how much of its plan is used. */
export type AgentUsage = {
  agentId: string;
  /** The subscription, for example "free" or "Max". */
  plan?: string;
  windows: UsageWindow[];
  /** When this was last read from the agent. */
  updatedAt: number;
  /** Why the last read failed; the windows are from the read before it. */
  error?: string;
};

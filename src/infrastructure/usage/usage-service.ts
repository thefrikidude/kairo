import type { AgentUsage } from "../../domain/usage.js";

/**
 * Keeps what each agent last reported about its plan. Reading is slow (a process starts), so a
 * read is shared by everyone who asks at the same time and repeated no more often than `minMs`.
 */
export class UsageService {
  private readonly known = new Map<string, AgentUsage>();
  private readonly reading = new Map<string, Promise<void>>();
  private readonly tried = new Map<string, number>();

  constructor(
    private readonly readers: Record<string, () => Promise<AgentUsage>>,
    private readonly changed: () => void,
    private readonly minMs = 60_000,
  ) {}

  /** Agents that can report usage. */
  supports(agentId: string): boolean {
    return agentId in this.readers;
  }

  all(): AgentUsage[] {
    return [...this.known.values()];
  }

  /** Reads one agent's usage unless it was read lately; resolves once the result is in. */
  refresh(agentId: string, force = false): Promise<void> {
    const reader = this.readers[agentId];
    if (!reader) return Promise.resolve();
    const running = this.reading.get(agentId);
    if (running) return running;
    if (!force && Date.now() - (this.tried.get(agentId) ?? 0) < this.minMs)
      return Promise.resolve();
    this.tried.set(agentId, Date.now());
    const read = reader()
      .then((usage) => {
        this.known.set(agentId, usage);
      })
      .catch((error: unknown) => {
        // Keep the last good numbers and say why they are old.
        const message = error instanceof Error ? error.message : String(error);
        const before = this.known.get(agentId);
        this.known.set(
          agentId,
          before
            ? { ...before, error: message }
            : { agentId, windows: [], updatedAt: Date.now(), error: message },
        );
      })
      .finally(() => {
        this.reading.delete(agentId);
        this.changed();
      });
    this.reading.set(agentId, read);
    return read;
  }
}

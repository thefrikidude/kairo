/** The computer running the app; matches the default `hostId` in the store. */
export const LOCAL_HOST_ID = "local";

/** What main needs from a connection to one host's daemon. */
export interface HostClient {
  /** Settles when the connection ends, for whatever reason. */
  closed: Promise<void>;
  close(): void;
}

/**
 * Main's live connection to each host's daemon, one per `hostId`. A closing connection removes
 * itself only while it is still the host's current one, so a late close of a replaced connection
 * cannot drop its successor.
 */
export class HostClients<C extends HostClient> {
  private readonly clients = new Map<string, C>();
  /** Hosts that have been connected at least once, so a dropped one reads as unavailable. */
  private readonly known = new Set<string>();

  /** `onLost` runs when a host's current connection closes on its own (not through `closeAll`). */
  constructor(private readonly onLost: (hostId: string) => void = () => {}) {}

  register(hostId: string, client: C): void {
    this.clients.set(hostId, client);
    this.known.add(hostId);
    void client.closed.then(() => {
      if (this.clients.get(hostId) !== client) return;
      this.clients.delete(hostId);
      this.onLost(hostId);
    });
  }

  has(hostId: string): boolean {
    return this.clients.has(hostId);
  }

  get(hostId: string): C {
    const client = this.clients.get(hostId);
    if (client) return client;
    if (this.known.has(hostId)) throw new Error("Kairo runtime is unavailable.");
    throw new Error(`No Kairo host named "${hostId}" is registered.`);
  }

  closeAll(): void {
    const clients = [...this.clients.values()];
    this.clients.clear();
    for (const client of clients) client.close();
  }
}

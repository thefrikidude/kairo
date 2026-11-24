/** A machine that runs a Kairo daemon. `local` is the computer running the app. */
export interface Host {
  id: string;
  name: string;
  /** The provider behind the host, such as "local" or "docker". Connection details come later. */
  kind: string;
  createdAt: number;
}

/**
 * What the app remembers about a workspace that lives on another host, so the sidebar can list it
 * while that host is stopped or offline. The host's own database stays the source of truth.
 */
export interface RemoteWorkspaceSummary {
  id: string;
  hostId: string;
  name: string;
  branch?: string;
  lastActiveAt?: number;
}

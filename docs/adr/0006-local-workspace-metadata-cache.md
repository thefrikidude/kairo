# ADR 0006: Cache lightweight workspace metadata locally for stopped or offline hosts

- **Status:** Accepted
- **Date:** 2026-11-24

## Context

Each host's Kairo daemon owns its workspaces, terminal sessions, and chat history in that host's
SQLite database. When a local Docker box is stopped (or a future remote host is offline), its
daemon is not running, so the desktop app cannot query it live.

We considered two approaches for the Mac app's local SQLite database:

1. **Cache lightweight workspace metadata locally:** Store a minimal read-only cache of each host's
   workspaces (id, name, branch, host id, last active timestamp) alongside the host list, refreshed
   whenever that host connects.
2. **Store only hosts locally:** Show no workspaces for a stopped/offline host until the user starts
   it and reconnects.

## Decision

**Cache lightweight workspace metadata** in the local SQLite database alongside the host list.

- Only tiny metadata fields are cached locally (~200 bytes per workspace); code, terminal output,
  and chat event journals remain solely inside each host's own SQLite database.
- When a box is stopped or unreachable, the sidebar still displays its workspaces (marked stopped /
  offline) so the user can tell what lives inside each box and trigger a start on click.
- Whenever a host's daemon connects, the live workspace list from that daemon replaces the local
  cached entries for that host.

## Consequences

- **Usable stopped-box UX:** Users with multiple stopped boxes can immediately see which projects
  and branches belong to each box without booting them first.
- **Negligible footprint:** Hundreds of cached workspace entries occupy only kilobytes on disk and
  negligible RAM.
- **Eventual sync:** If a workspace is changed outside Kairo while a box is stopped, the local
  sidebar cache refreshes as soon as the box starts and connects.

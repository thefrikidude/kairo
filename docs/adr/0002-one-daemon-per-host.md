# ADR 0002: One Kairo daemon per host

- **Status:** Accepted
- **Date:** 2026-11-24

## Context

Kairo's desktop app will connect to multiple hosts (`local`, SSH servers, and later cloud boxes).
For cloud boxes, each box is its own Linux VM, so one daemon per box and one daemon per machine
are identical. For a shared SSH host that holds multiple workspaces or projects, we needed to
decide whether Kairo should run a single daemon per machine or support multiple daemons on the same
machine.

## Decision

Run **one Kairo daemon per host** (one per machine).

- The Electron main process maintains a simple one-to-one mapping from `hostId` to daemon client
  (one SSH tunnel, one token, one SQLite database per host).
- A shared SSH host runs all of its workspaces, terminals, and chats through that single daemon,
  matching how `local` works on macOS today.
- Stronger isolation between projects or tasks comes from provisioning separate cloud boxes (each
  with its own VM and daemon), not from multiplexing multiple daemons on a single host.

## Consequences

- **Simpler transport and state management:** No per-project socket discovery, port/path
  multiplexing, or multiple daemon lifecycles on the same machine.
- **Shared blast radius on a shared SSH host:** Restarting or upgrading the daemon on a shared SSH
  host affects all workspaces on that host at once.

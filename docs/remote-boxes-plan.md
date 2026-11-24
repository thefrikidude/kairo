# Sandboxed boxes (local Docker first, remote SSH and cloud later)

Status: active design. Originally proposed 23 November 2026 as remote-only boxes; updated 24
November 2026 after design review (see [GLOSSARY.md](../GLOSSARY.md) and
[docs/adr/](adr/)). Nothing here is built yet.

## Goal

Give coding agents isolated Linux **boxes** managed directly from Kairo—starting with **free local
Docker boxes** on the user's Mac, using the same multi-host daemon architecture so bring-your-own
SSH servers and cloud providers (Hetzner, Fly Machines, etc.) can plug in later without rewriting
Kairo's core.

A hosted/managed Kairo cloud service (accounts, billing, backend of ours) remains out of scope.

## Settled decisions (ADRs)

- **[ADR 0001](adr/0001-remote-daemon-prebuilt-bundles.md) — Prebuilt Linux daemon bundles:** Ship
  self-contained `linux-arm64` and `linux-x64` daemon bundles (including Node.js `>=24.21.0`,
  `node-pty`, and `better-sqlite3`). Prototype this first before committing the rest of the stack.
- **[ADR 0002](adr/0002-one-daemon-per-host.md) — One daemon per host:** Every host (`local`, a
  Docker box, or a future SSH/cloud host) runs one Kairo daemon. Main keeps a 1-to-1 `hostId` to
  daemon-client map.
- **[ADR 0003](adr/0003-remote-agent-sign-in.md) — Sign in inside the box:** Agent CLIs always sign
  in directly inside the box's interactive terminal. Kairo never copies macOS credential files into a
  box. Template snapshots carry sign-in state forward.
- **[ADR 0004](adr/0004-local-linux-boxes-first.md) — Local Linux boxes first:** Build the `docker`
  box provider first (compatible with Docker Desktop, OrbStack, or Colima) for $0 and offline use.
  Defer SSH hosts and paid cloud providers until local boxes work end to end.
- **[ADR 0005](adr/0005-isolated-code-inside-box.md) — Isolated code inside the box:** Repos are
  cloned onto the box's own Linux filesystem (no host Mac folder bind mounts). Review happens in
  Kairo's diff/file panel; finished work leaves via Git branches/pushes.
- **[ADR 0006](adr/0006-local-workspace-metadata-cache.md) — Local workspace metadata cache:** The
  local SQLite DB stores the host list plus lightweight workspace metadata (~200 bytes/workspace)
  so stopped boxes still show their workspaces in the sidebar. Full chat history and sessions stay
  inside each box's own SQLite DB.

## Design

### Host, Box, and Provider

Terms are fixed in [GLOSSARY.md](../GLOSSARY.md):

- **Host:** Any machine running a Kairo daemon (`local`, a Docker box, or later an SSH/cloud host).
- **Box:** A host Kairo created through a provider, supporting `create`, `start`, `stop`,
  `snapshot`, `restore`, and `delete`.
- **Provider:** Adapter implementing lifecycle + daemon reachability.
  - `local`: built-in macOS host (today's behavior).
  - `docker`: first box provider—creates isolated Linux containers via the `docker` CLI, maps
    snapshots to Docker images (`docker commit`), and bridges Kairo to the box's daemon.
  - `ssh` and cloud adapters (`hetzner`, `fly`, etc.): future providers behind the same interface.

### Reaching the daemon inside a local Docker box

Today the daemon listens on a local Unix socket (`daemon.sock`) with a token handshake and
ownership lock. Inside a Docker box, the daemon runs the exact same way on Linux, and the `docker`
provider bridges a local transport on the Mac to the container's `daemon.sock` (for example via a
loopback/stdio bridge over `docker exec`, keeping the daemon unexposed to the network) and runs the
same token handshake.

### User workflow (`/sandbox` task-first flow)

Rather than forcing users to manage boxes manually before starting work, the primary entry point is
task-first:

- Inside any project, the user runs `/sandbox <prompt>` (or toggles a **Sandbox** option in the
  composer).
- **One fresh container per `/sandbox` task:** Kairo stamps out a brand-new Docker container from
  the saved template image (blueprint) so parallel sandbox tasks never clash on ports, packages, or
  databases. Follow-up messages and extra terminal tabs for that task stay inside its container.
- **First-time template setup:** On the very first `/sandbox` run (when no template image exists
  yet), Kairo opens an interactive terminal in a base box for one-time agent sign-in (e.g. Claude,
  Codex) and saves that as the reusable template image. Every subsequent `/sandbox` box wakes up
  already signed in.
- **Offline-friendly Git transfer:** Kairo copies the project's current Git branch into the box via
  `git bundle` (no host bind mounts, works even with private or unpushed local commits). Finished
  work leaves either by pushing a branch/PR from the box or pulling the branch back to the Mac.
- **Box management:** A compact Boxes list remains available for stopping, starting, deleting, or
  updating the template snapshot.

### What lives inside a box

- Linux userland (`ubuntu`/`debian` base image) with `git` and common dev tooling.
- The prebuilt Kairo Linux daemon bundle (`linux-arm64` on Apple Silicon, `linux-x64` on Intel)
  with its own Node.js, `node-pty`, and `better-sqlite3`.
- Agent CLIs (`claude`, `codex`, etc.) installed and signed in once inside the box (or baked into a
  template snapshot).
- Cloned Git repositories and worktrees on native Linux disk.
- The box's own SQLite database holding its workspaces, terminal sessions, and chat history.

## What changes in the code

1. **Domain & local persistence:** Add `hostId` (default `local`) to `TaskWorkspace`, plus `hosts`
   and cached `remote_workspaces` tables via a numbered SQLite migration (with a legacy-DB test).
2. **Host-to-client map in main:** Replace the single `daemon` client in `main/index.ts` with a
   per-host client map, merged bootstrap/list responses, host-tagged events, and per-host connect /
   reconnect / stop policy. New IPC methods follow the five-file path in `AGENTS.md`.
3. **Transport & launcher abstraction:** Generalize `daemon-launcher.ts` so `local` uses local
   socket + `spawn`, while `docker` starts/connects to the daemon inside a container.
4. **Linux daemon bundle (prototype first):** Build a self-contained `linux-arm64` (and `linux-x64`)
   daemon bundle with Node.js, `node-pty`, and `better-sqlite3`, and verify it boots and passes
   handshake/terminal/SQLite checks inside a fresh Docker container.
5. **Docker box provider:** Implement `create`, `start`, `stop`, `snapshot` (`docker commit`),
   `restore`, and `delete`, tagging all Kairo-owned containers/images with a label so Kairo only
   touches its own resources.
6. **Host-aware desktop actions:** Disable macOS-only actions ("Open in Cursor", "Reveal in Finder",
   local folder pickers) for non-`local` workspaces. Agent discovery queries the target host's
   daemon.
7. **UI:** `/sandbox <prompt>` composer entry point (and Sandbox toggle) that creates a fresh box
   per task automatically, a compact Boxes list for stopping/starting/deleting/updating snapshots,
   box badges on workspaces, clear states (`starting`, `running`, `stopped`, `error`—including
   "Docker not running"), one-click start on stopped box workspaces, "Pull branch to Mac" export,
   and a one-time interactive agent sign-in walkthrough for building the base template image.
8. **Tests:** Unit tests for the host store migration and Docker provider CLI adapter, plus real
   E2E checks verifying create, terminal/chat, stop, cached sidebar recovery, restart, and
   snapshot-clone inside Docker.

Unchanged: terminals, ACP chats, the chat journal, Git review, file browsing, and the daemon
protocol itself. They run inside whichever host owns the workspace.

## Build order

1. **Prototype the Linux daemon bundle in Docker.** Prove Node + `node-pty` + `better-sqlite3` +
   daemon handshake work inside a clean `linux/arm64` container on macOS before changing the app.
2. **Host model and SQLite migration.** Add `hostId` (default `local`), `hosts` table, and cached
   workspace metadata table, with a legacy-DB test and no behavior change yet.
3. **Host-to-client map in `main`.** Refactor `main/index.ts` to route through a host map with only
   `local` registered; existing tests and `daemon-e2e.mjs` must pass unchanged.
4. **Docker provider (`create`, `start`, `stop`, `delete`) + daemon bridge.** Connect Kairo's main
   process to a daemon running inside a Docker container and run terminals, chats, files, and Git
   review against it.
5. **`/sandbox` flow, Git bundle transfer, & stopped-box UI.** Wire `/sandbox <prompt>` (fresh
   container per task, `git bundle` repo copy into the box, pull-branch export back to Mac), box
   status badges, stop/start/delete controls, and cached workspace display when stopped.
6. **One-time template box & agent sign-in flow.** First-run interactive terminal inside a base box
   for signing in to Claude/Codex and installing tools, then snapshotting it (`docker commit`) into
   the reusable template image that subsequent `/sandbox` runs stamp out in seconds.
7. **Future (deferred): SSH hosts & cloud providers.** Plug an `ssh` provider and cloud adapters
   (Hetzner, Fly Machines, etc.) into the same `Provider` interface for always-on remote work when
   the laptop is closed.

## Risks

- **Docker daemon availability:** Users must have Docker (Docker Desktop, OrbStack, or Colima)
  running; Kairo needs clear, actionable messaging when Docker isn't installed or started.
- **Native module packaging:** Building `node-pty` and `better-sqlite3` cleanly for Linux from a
  macOS dev workflow is the riskiest technical piece—hence prototyping it as build step 1.
- **Git credentials inside isolated boxes:** Since code is cloned inside the box (no host bind
  mounts), cloning private repos and pushing branches requires a clean, explicit auth path (such as
  `gh auth login` inside the box or SSH agent forwarding on user opt-in).
- **Disk usage from snapshots:** Docker images/containers can grow over time; Kairo should label
  everything it creates and make deleting old boxes and snapshots easy from the UI.

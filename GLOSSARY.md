# Glossary

Shared terms used across Kairo code, design docs, and UI.

## Daemon

Kairo's own background Node.js process that owns terminals (`node-pty`), ACP chat sessions, the
SQLite history journal, Git review/worktree inspection, and installed-agent discovery on the
machine where it runs. There is one daemon per host (see
[Sandboxed boxes](docs/internals/remote-boxes.md#one-daemon-per-host)).

## Host

Any machine running a Kairo daemon. `local` (the user's Mac) is a host, a bring-your-own SSH
server is a host, and a cloud VM created by Kairo is also a host. The desktop app maintains one
daemon connection per host.

## Box

A **host** created and managed by Kairo through a box provider (initially a local Docker Linux box,
and later a cloud VM), which Kairo can create, start, stop, snapshot, restore, and delete. Do not
call `local` (your Mac itself) or a bring-your-own SSH host a "box", since Kairo did not create
them and cannot delete them.

## Provider

The adapter behind a host's lifecycle and connection transport. Box providers (`docker` first, and
later cloud adapters like Fly or Hetzner) implement full box lifecycle (`create`, `start`, `stop`,
`snapshot`, `restore`, `delete`) plus daemon reachability. `ssh` is a future minimal provider for
existing machines: it creates nothing and only connects to and manages the Kairo daemon on them.

## Workspace

A folder, Git checkout, or Git worktree where terminals and chats run. Every workspace belongs to
exactly one **host** (default `local`).

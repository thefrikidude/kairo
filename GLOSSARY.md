# Glossary

Shared terms used across Kairo code, design docs, and UI.

## Chat

A conversation with an agent over ACP, and any plain shells opened beside it. It belongs to a **project** or to
none ("No project"), and runs in the project's folder or in its own Git worktree; a chat with no
project gets a private folder. Several chats can share a folder: they see the same files but not
each other's conversation. A task delegated by a chat is a child chat, listed under its parent.
Every chat belongs to exactly one **host** (default `local`).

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

## Project

A folder or Git repository the user has added to Kairo. It can have any number of chats, including
none, and keeps the settings for worktrees made from it (setup script, copied files, base branch).

## Settled

A **chat** set aside as finished, by the user or after a period without activity. It is not deleted
or archived, and can be un-settled.

## Snoozed

A **chat** hidden until a time the user picks. It comes back early if it needs the user or fails.

## Workspace

Not a user-facing term. It is the older name for a **chat** that the code still uses in places
(`TaskWorkspace`, `workspaceId`, the `workspace:*` IPC channels); see
[Projects and chats](docs/internals/projects-and-chats.md#names-kept-from-workspaces).

## Working

A **chat** is Working while its agent is busy, or is waiting on work it will resume from, such as a
delegated task. A chat that needs the user or has failed is not Working. A command left running in a
terminal, such as a dev server, does not make a chat Working.

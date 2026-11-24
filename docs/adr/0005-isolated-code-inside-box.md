# ADR 0005: Project code lives inside the box (no host bind mounts)

- **Status:** Accepted
- **Date:** 2026-11-24

## Context

When running a local Docker Linux box on macOS, project source code can either live on the
container's own Linux filesystem (cloned via Git) or be bind-mounted directly from a folder on the
host Mac.

## Decision

Project code lives **exclusively inside the box's Linux filesystem** (cloned via Git), with **no
default bind mount** of host Mac project folders into the container.

Users inspect changes through Kairo's built-in diff/review panel and file viewer (powered by the
daemon inside the box) and move finished work out via Git branches/pushes.

## Consequences

- **Real sandboxing:** Agents running inside a box cannot read, corrupt, or delete files on the
  user's Mac.
- **Better performance and compatibility:** Native Linux filesystem speed for `git`, package
  installs, and builds, with no macOS vs. Linux `node_modules` or native-addon collisions.
- **Uniform remote/local workflow:** Local Docker boxes behave identically to future SSH and cloud
  boxes—no Mac-only file path shortcuts.
- **No direct Finder/local-IDE editing:** Local macOS actions like "Open in Cursor" and "Reveal in
  Finder" are disabled for box workspaces.

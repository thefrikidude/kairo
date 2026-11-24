# ADR 0001: Prebuilt bundles for the remote Kairo daemon

- **Status:** Accepted (pending prototype in build step 3)
- **Date:** 2026-11-24

## Context

To run workspaces and agents on a remote Linux machine, Kairo must install and start its own daemon
there. The daemon requires Node.js (`>=24.21.0`) plus two native C++ addons (`node-pty` and
`better-sqlite3`) compiled for the remote machine's operating system and CPU architecture.

Two approaches were considered:

1. **Prebuilt per-platform bundles:** Build self-contained Linux bundles (including Node.js and the
   compiled native addons) for `linux-x64` and `linux-arm64`, upload the matching bundle over SSH,
   and start it.
2. **Compile on the remote:** Upload source code and build native addons on the remote machine.

## Decision

Ship **prebuilt per-platform bundles** for `linux-x64` and `linux-arm64`, including Node.js.
Unsupported platforms return a clear "unsupported platform" error rather than attempting to compile
on the remote.

We will still prototype the packaging and upload path first (build step 3 of
`docs/remote-boxes-plan.md`) before committing the rest of the remote stack to a specific bundle
format.

## Consequences

- **Faster, reliable setup:** Connecting to a fresh SSH host or spinning up a new cloud box does not
  require Node 24.21+ or C++ build tools (`python`, `make`, `g++`) to be preinstalled.
- **Build matrix ownership:** Kairo must build and publish Linux `x64` and `arm64` daemon artifacts
  alongside macOS builds.
- **Platform scope:** Non-Linux or uncommon CPU architectures are explicitly unsupported unless
  added to the build matrix later.

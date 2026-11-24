# ADR 0003: Agent sign-in always happens on the remote host

- **Status:** Accepted
- **Date:** 2026-11-24

## Context

Agents running on a remote Linux host (Claude Code, Codex, and 40+ other CLIs) need to be
authenticated before they can run tasks. We considered two approaches:

1. **Sign in directly on the remote host:** Open an interactive terminal on the remote machine and
   let each CLI run its own sign-in flow.
2. **Copy credentials from macOS:** Read local auth files (such as `~/.claude` or `~/.codex`) on
   the user's Mac and upload them to the remote machine.

## Decision

**Always sign in directly on the remote host** through an interactive terminal managed by Kairo.
Kairo never copies local agent credential files from the user's laptop to a remote machine.

For cloud template boxes (build step 9), the user signs in once on the template Linux box before
taking the snapshot, and cloned boxes inherit that Linux-native sign-in state.

## Consequences

- **Works across all 45+ agents:** Kairo does not need per-CLI credential scraping or format
  maintenance, and avoids macOS Keychain vs. Linux storage mismatches.
- **Clear security boundary:** Each agent CLI owns its own authentication and storage on the host
  where it runs, matching Kairo's local model.
- **One-time setup per host or template:** Users sign in once per agent on a new SSH host, or once
  per template snapshot for cloud boxes.

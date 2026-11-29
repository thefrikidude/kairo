# Kairo

**All your coding agents, side by side, in one window.**

Claude Code, Codex, Antigravity, OpenCode, Cursor, Grok and many more run on your Mac, signed in with the accounts you already have. Kairo gives each piece of work its own chat, keeps parallel agents out of each other's way, and shows you what they changed.

![Kairo with chats from two projects in the sidebar, a conversation about a rate limiter fix, and its diff open for review](docs/assets/kairo.png)

<sub>Shown with demo data.</sub>

## What you get

- **One place for every agent.** Claude and Codex chat directly in Kairo. The others run as their own command-line apps in real terminals.
- **Parallel work without collisions.** Start a chat in its own Git worktree and branch, or share the project folder when you want to.
- **See who needs you.** Every chat shows whether its agent is working, waiting for your approval or idle.
- **Review before you ship.** Browse files and read unified or split diffs next to the conversation.
- **Agents that delegate.** Switch on orchestration and Claude or Codex can split a job into tasks that run in their own worktrees. It is experimental and off by default.
- **Nothing new to pay for.** Kairo has no model of its own and no API-key settings. Each agent keeps its own login, models and conversations.

## Quick start

You need macOS, Git, Node.js 24.21 or newer and pnpm. Install and sign in to at least one agent CLI; plain terminals need none.

```sh
pnpm install
pnpm desktop:dev
```

For a production build and local preview:

```sh
pnpm desktop:build
pnpm desktop:preview
```

When the app opens, select **Add folder**, choose a project, and select **New chat**.

Kairo currently runs from source. Installers, signing and release distribution are not configured.

## Learn more

- [Using Kairo](docs/guide.md): chats, worktrees, project setup, delegation and shortcuts.
- [Internal notes](docs/README.md): design decisions for contributors.

## Built with

TypeScript, React, Electron, Node.js, xterm.js, node-pty, SQLite and the [Agent Client Protocol](https://agentclientprotocol.com).

## Development and verification

```sh
pnpm check
pnpm test
pnpm desktop:build
node scripts/verify/daemon-e2e.mjs
```

Set `KAIRO_ACP_AGENT` to a JSON array such as `["node","dist/infrastructure/acp/fixture-agent.js"]` to chat with a small fixture agent instead of the real adapter; the chat and delegation tests use it, so they need no agent or provider usage. `scripts/verify/control.mjs` launches an isolated app with fixture agents so a change can be driven and screenshotted like a user would.

An additional **opt-in, experimental** smoke exercises installed, authenticated Codex and OpenCode:

```sh
node scripts/installed-agent-smoke.mjs
```

It sends small proof tasks to real agents and can consume provider usage. `KAIRO_NATIVE_CODEX_MODEL` and `KAIRO_NATIVE_OPENCODE_MODEL` override the test models without modifying CLI configuration; otherwise the CLIs use their configured models. `KAIRO_NATIVE_OUTPUT` selects the evidence directory. Native CLI trust, model availability and authentication can affect the run; a complete installed-agent workflow/restart pass is still pending verification.

`node scripts/desktop-benchmark.mjs` measures fresh launches and painted session switching with 24 chat/session records and fixture CLI terminals. `KAIRO_BENCH_RUNS` controls sample count; `KAIRO_BENCH_OUTPUT` selects the report directory. Stage measurements separate Kairo-owned RSS from shells/agents, and include noisy output and three open/close recovery cycles. `KAIRO_BENCH_EMPTY=1` measures idle startup and memory. Shared pages may be counted repeatedly. Compare compatible terminal-desktop revisions only.

Orca-derived catalog metadata is attributed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

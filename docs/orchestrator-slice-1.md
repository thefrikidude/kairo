# Orchestrator, slice 1

Status: built, and **off by default** (set `KAIRO_ORCHESTRATOR=1` to give agents the tool server; see "As built" at the end). Written 16 November 2026 after reading t3code's
`docs/orchestration-v2/orchestrator-mcp-server.md` (checked out under `~/Computer-Science/open-source/t3code`).

## Idea

The orchestrator is an ordinary ACP chat. Kairo gives it tools through an MCP server, so any ACP
agent can delegate work to child chats. The goal is autonomy with few interruptions: children run on
their own and only pull the human in when something needs them (a question, an approval, a failure).

## Scope

Built: the MCP server, child chats, a parent link, nested display, escalation of child questions
and approvals. Not built: the daemon (agents stop when the app quits), scheduled tasks, steering
(cancel and restart only), forking, cross-provider model lists.

## 1. MCP server

- Local HTTP endpoint on `127.0.0.1` on a random port, started by the backend. Server name
  `kairo`. HTTP, not stdio, so the same endpoint works for every child and needs no extra process.
- Passed to every ACP session in `session/new` / `session/resume` `mcpServers` (today `[]`), with
  `Authorization: Bearer <token>`. Only if the agent advertises HTTP MCP support
  (`agentCapabilities.mcpCapabilities.http`).
- One token per agent session, scoped to (chat id, session id). Expires when idle, revoked when the
  session closes, never written to SQLite. A request without a valid token is refused.

## 2. Tools

| Tool                        | What it does                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------ |
| `delegate_task`             | Creates a child chat and sends it the task. Input below.                                               |
| `task_status`               | Status, summary, diff stats and any pending question or approval of one child.                         |
| `task_cancel`               | Stops a child.                                                                                         |
| `orchestrator_capabilities` | Which agents are installed and usable, with a short model list (current models only, a count omitted). |
| `ask_user`                  | Puts a question card in the orchestrator's own chat and returns the answer.                            |

`delegate_task` input: `task`, `agent?`, `model?`, `title?`, `role?`
(`implementation | research | review | test | general`), `mode?` (`async` default, or `wait`),
`timeoutMs?`, `permissions?` (`approval-required | auto-accept-edits`), `clientRequestId?`.

Rules taken from t3code:

- The child gets only the task text and the role line. The parent's history is not copied.
- `mode: "wait"` returns on completion, on timeout (the child keeps running, `waitTimedOut: true`),
  or when the child has a pending question or approval (`hasPendingQuestion: true`). That last case
  is the "only interrupt me when it matters" behaviour.
- Statuses: `queued | running | waiting | completed | failed | cancelled | interrupted`.
- `clientRequestId` makes a retried `delegate_task` return the existing child instead of a new one.
- Concurrent children are capped (start at 4); extra requests stay `queued`.

## 3. Child chats and data

- A child is a chat workspace with `parent_chat_id` (new nullable column, migration 5). It uses its
  own Git worktree when the parent is in a repository, otherwise the parent's folder.
- `delegated_from` on sessions is not used: chats have no session row. `parent_chat_id` is the link.
- A `delegated_tasks` table holds `(id, parent_chat_id, child_chat_id, role, status, request_id,
summary, created_at, finished_at)`. Child history stays in `chat_events` as for any chat.
- Test with a migration test that opens a legacy database, as `AGENTS.md` requires.

## 4. Escalation

- A child's permission request or `ask_user` question appears in the child's thread and as a card in
  the orchestrator's thread, with the same buttons. Answering either answers both.
- `permissions: "auto-accept-edits"` lets a child edit inside its worktree without asking.
  Anything else still asks.

## 5. UI

- Children nest under the orchestrator in the sidebar with a status dot.
- The orchestrator's thread shows a task card per child: title, status, summary, link to open it.

## Tests

Everything runs against the fixture ACP agent (`src/infrastructure/acp/fixture-agent.ts`): add a
fixture command that calls the MCP tools. No real agent use. Cover token scoping and expiry, wait
exits (done, timeout, question), idempotent spawn, the child cap, escalation answers, and the
migration.

## Done when

With the fixture agent, an orchestrator chat delegates two tasks, one child asks a question, the
question shows in the orchestrator's chat, answering it lets the child finish, and both results
come back to the orchestrator. `pnpm check`, `pnpm test` and `pnpm format:check` pass.

## As built

Built as planned, with these differences:

- **Worktrees are built (follow-up to slice 1).** `delegate_task` takes `isolation`: `worktree` or
  `shared`. Inside a Git project the default is a worktree: a new branch `kairo/<title>-…` made
  from the parent's branch (its committed work, not uncommitted changes), created and set up with
  the project's own setup script before the call returns. Where there is no Git, or with
  `shared`, the child works in the parent's folder. A worktree child is an ordinary workspace
  with `parent_chat_id` set, so it shows nested under its orchestrator in the project, can be
  reviewed in the review panel and is deleted like any worktree. Merging a child's branch back is
  left to the user. Any workspace's chat can orchestrate, not only chats on this computer.
- **`task_status` has no diff stats** and `orchestrator_capabilities` lists agents, not models.
  Both need the review code and a running agent, and neither blocks delegation.
- **`delegate_task` also takes `model` and `effort`**, in the agent's own names (Claude: `haiku`,
  `low`). They are applied when the child's agent starts; an unknown value is ignored.
- **`task_status` also takes `wait: true`**, with the same exits as `delegate_task`'s wait mode.
- **Finishing is not pushed to the agent.** A finished async task adds a notice to the parent's
  thread and updates its task card; the agent learns of it when it calls `task_status`.
- **Children get no tools** (no nested delegation), and tasks that were still going when the app
  quit are marked `interrupted` on the next start.
- **`ask_user` answers come from the next message** the user sends in that chat, or from the
  option buttons on its card.
- Every ACP chat of an agent that supports HTTP tool servers is given the `kairo` server, not only
  chats meant to orchestrate. The tool descriptions tell the agent to delegate only when asked.
- A token lasts until its agent session ends, 12 hours without use, or 24 hours in all.

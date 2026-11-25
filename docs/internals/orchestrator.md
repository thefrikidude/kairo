# Orchestrator

An ordinary chat can hand work to child chats. Kairo gives its agent tools through a local `kairo`
MCP server; the code is in `src/infrastructure/orchestrator`. The design follows t3code's
`docs/orchestration-v2/orchestrator-mcp-server.md`.

The aim is few interruptions: children run on their own and pull the user in only for a question,
an approval or a failure.

## Switching it on

It is off by default. **Agent orchestration** in Settings → General saves the choice;
`KAIRO_ORCHESTRATOR=1` applies only while nothing is saved. An agent process receives its tool
servers when it starts, so a change takes effect when a chat next reconnects, on its next message.
A chat with background commands still running reconnects only after they end, because reconnecting
would kill them.

## Tool server

- It is HTTP on the loopback interface, not stdio, so one server covers every chat with no extra
  process. Only agents that advertise HTTP MCP support receive it.
- Each agent session has its own token. Tokens are never written to SQLite.
- Every chat of a supporting agent gets the server, not only chats meant to orchestrate. The tool
  descriptions are what tell the agent to delegate only when asked.

## Child chats

- A child sees only the task text and its role, never the parent's conversation.
- A child gets no tools, so delegation never nests.
- The link is the child's `parent_chat_id`. `delegated_from` on sessions is unused, because a chat
  has no session row.
- Inside a Git project a task gets its own worktree by default, so parallel tasks cannot overwrite
  each other. The branch starts from the parent's branch: the child sees committed work, not
  uncommitted changes. Merging it back is left to the user.
- A `shared` task, or one outside Git, still has a private chat folder, but its agent works in the
  parent's folder.
- Only a few tasks run at once and the rest queue, because each costs an agent process.

## Waiting and wake-ups

- Only the user can answer a child's approval request. It shows as a card in the parent chat, and a
  waiting call returns early so the parent agent can say so.
- A parent that is not waiting is woken when a child finishes or needs approval. The wake waits
  until the parent is idle, combines updates that arrived meanwhile, skips ones the parent already
  read, and adds no user message to the chat.
- Tasks still running when the backend restarts are marked interrupted. Quitting the app does not
  stop them while the daemon stays running.

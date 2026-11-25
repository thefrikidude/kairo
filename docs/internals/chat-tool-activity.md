# Chat tool activity

Kairo shows what an agent is doing, clearly and once. It never starts or manages sub-agents; the
agent does that.

## Behaviour and reasons

- Calls that run one after another share one line, which opens in place. There is no side panel for
  foreground calls: it was considered and not wanted. The look follows Claude's desktop app.
- Commands left running in the background are listed in the **Background tasks** panel.
- The line uses the agent's own description. Claude's app has nicer past-tense phrasing, but it
  comes from a summary message the adapter does not forward over ACP, so Kairo cannot copy it.

## What adapters send

Captured from `@agentclientprotocol/claude-agent-acp@0.107.0`. Other agents differ, so capture a
real run before trusting a new one.

- A call is one `tool_call` followed by `tool_call_update`s with the same `toolCallId`. The first
  has a generic title and often no input; the real title, input and output arrive in updates.
- Read generic ACP fields first and use `_meta` only as an extra, so other agents degrade
  gracefully.
- Claude names the tool, and a sub-agent call's parent, in `_meta.claudeCode`.
- Codex streams command output in `_meta.terminal_output_delta`, not in `content`, and reports a
  failed command's exit code in `_meta.terminal_exit`.
- Kairo offers no terminal capability, so output arrives as text.

## Storage

The journal gets one `tool_call` event per call, in order, and stays append-only. Progress updates
only that call's row in `chat_tool_calls`. Long output is cut before saving. All records are sent
with the thread, so very large threads are not trimmed.

## Background commands

- The agent reports a background command as completed at once, although it is still running.
- Kairo follows it through its output file. The file's path is read from a sentence in the agent's
  reply, and Claude ends the file with a line such as `[exited with code 0]`.
- The chat counts as working until the command ends, and what the agent then says unprompted is
  saved to the chat.
- After a restart Kairo can no longer follow these commands, even if they are still running.

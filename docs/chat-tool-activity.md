# Grouped tool activity and the details panel

Status: proposal. Written 16 November 2026 after capturing a real Claude run (Haiku, through
`@agentclientprotocol/claude-agent-acp@0.107.0`) and reading the ACP schema.

## Goal

Kairo's chat is a client for agents. The agents do the work, including splitting it up; Kairo
shows what is happening, clearly and once:

- While an agent works, one row says **Running commands**. When it is done the row says
  **Ran 3 commands** (or **Read 2 files**, **Edited 1 file**, and so on).
- Clicking the row opens the right sidebar with every call in order: the command, its output,
  its status, with proper formatting. Edits show as diffs.
- The chat always says whether the agent is running, waiting for approval, or asking a question.

Today every tool call is a separate line showing only the adapter's first, generic title
("Terminal", "Read File", "Task"), and nothing says whether the call finished.

## Reference design (Claude desktop, supplied 16 November 2026)

How the same prompt ("send hi after 5 seconds") looks in Claude's own app, which Kairo should match:

- **Running:** one quiet line with a spinner, a short description and a live timer, then a chevron:
  "Waiting 5 seconds then printing hi 6s ›". The agent's reply comes after it.
- **Done:** the same line in the past tense, collapsed: "Waited 5 seconds then printed hi ›".
- **Expanded (click the line):** a card titled with the tool ("Bash"), the command on a `$` line in
  monospace with syntax colours, and the output under it ("hi").
- Several calls in a row share one such line; the expanded view lists them one after another.

What the adapter gives Kairo for this (from the captures): the tool name, the command, the output
and `rawInput.description` (an imperative phrase such as "Print hello"), plus start and finish, so
the timer and the expanded card are fully possible. The nicer present and past phrasing in Claude's
own app comes from a summary message the adapter receives but does not forward over ACP, so Kairo
cannot copy it. Use the description as given, with "Running" and "Ran" in front, or fall back to the
command.

Open question: Claude's app expands the call in place; the plan below also has a side panel. Decide
whether the side panel is still wanted or in-place expansion is enough.

## What the adapter sends (captured)

For each tool call the stream is one `tool_call` followed by several `tool_call_update`s, all with
the same `toolCallId`:

| Part     | Example                                                                                             |
| -------- | --------------------------------------------------------------------------------------------------- |
| start    | `tool_call`: `kind: execute`, `status: pending`, `title: "Terminal"`, `name: "Bash"`, empty input   |
| title    | update: `title: "echo hello"` (a read becomes `Read /path/README.md (1 - 1)`)                       |
| input    | update: `rawInput: {command, description}` or `{file_path, limit}`                                  |
| output   | update at the end: `status: completed`, `content: [text in a markdown fence]`, `rawOutput: "hello"` |
| location | read and edit calls carry `locations: [{path}]`                                                     |
| metadata | `_meta.claudeCode.toolName` (Bash, Read, Agent, …) and, on later updates, richer `toolResponse`     |

Sub-agents (Claude's own `Agent` tool) arrive as a normal call (`kind: think`, `name: "Agent"`,
`title: "Task"`, then the description), and the calls the sub-agent makes arrive in the same
stream with `_meta.claudeCode.parentToolUseId` equal to the parent call's id. So nesting can be
shown. There is no `terminal` content because Kairo does not offer the terminal capability; output
comes as fenced text and `rawOutput`. Edits are expected to arrive as `diff` content (not yet
captured). The adapter also sends `plan`, `usage_update` and `session_info_update`, which are not
used here, and prints some `Unexpected case` lines to stderr that can be ignored.

Kairo currently reads only the first `tool_call` and drops every `tool_call_update`, which is why
nothing shows a result, a status or a real command.

## Built so far

Decided 16 November 2026: commands run in the foreground **expand in place** in the chat, and
commands left running in the background go to a **Background tasks panel** in the right sidebar,
opened from a three-dot menu at the top right.

- **Records:** every tool call is merged from its updates into one stored record (tool name, kind,
  command, the agent's description, output cut to 32 KB, timing, status), linked to its chat event
  (migration 7). Calls still running when the app restarts are marked interrupted.
- **In the chat:** calls that run one after another are one line that opens in place. While
  running: a spinner, the description and a live timer. Afterwards: the description, or a count
  such as "Ran 2 commands, read 1 file". Opened: a card with the tool name, the command on a
  coloured `$` line and its output. A sub-agent's calls nest inside its call.
- **Background commands:** a command started in the background is "completed" at once, so Kairo
  keeps it as a running task and follows its output file, which Claude ends with a line such as
  `[exited with code 0]` (the path is taken from the agent's sentence, without its full stop). The
  chat shows "Running in the background: …" with a link; the panel lists Running and Finished tasks
  with the command and live output. The agent reads as working until the command ends, and what it
  says on its own afterwards is saved to the chat.
- **Status:** an agent with a call running is always working, never stalled.

Not built: the side panel for foreground calls (not wanted, they open in place), merging history
between agents, and trimming very large threads (all records are sent with the thread).

## Design

### 1. Capture (backend)

- `AcpSession` handles `tool_call_update`, merging updates into one record per `toolCallId`:
  `{id, parentId?, kind, name, title, status, input, output, content, locations, startedAt,
finishedAt}`. Generic fields (`kind`, `title`, `content`, `rawInput`, `rawOutput`) come first;
  `_meta.claudeCode` is used only as an extra, so other agents degrade gracefully.
- Live calls are part of `ChatLive` (`tools`), so a running call shows up at once.
- Journal: a new table `chat_tool_calls(workspace_id, tool_call_id, event_seq, parent_id, kind,
name, status, title, input_json, output_text, content_json, locations_json, started_at,
finished_at)`. The chat still gets one `tool_call` event per call, in order, so history
  stays append-only and ordered; only the table row is updated as the call progresses. Migration 7,
  with a legacy-database test.
- Size: outputs are capped (64 KB each, marked truncated). `chat:thread` returns the light fields
  only; the full output is fetched when a call is opened (`chat:tool-call`).
- Calls still running when an agent process dies or the app quits are marked `interrupted`.
- Old `tool_call` events (title only) keep rendering, as a single "Used <title>" entry.

### 2. Grouping in the chat

- A pure function turns the message list into rows: consecutive tool calls, with nothing from the
  user or agent between them, form one **activity group**. Calls whose `parentId` is another call
  nest under that call and do not appear in the chat on their own.
- Header text from counts by kind: execute → "commands", read → "files", edit/delete/move →
  "edited files", search → "searches", fetch → "web pages"; mixed groups read "Ran 2 commands, read
  1 file". While any call is running: "Running commands" with a small spinner; failed calls colour
  the header.
- A sub-agent shows as its own row ("Sub-agent: Count files in folder", with a count of what it
  ran), and its inner calls are in the panel only.
- Tested as a pure function with captured sequences.

### 3. Details panel (right sidebar)

- A new **Activity** panel next to Files and Review. Clicking a group (or sub-agent row) opens it
  and scrolls to that group; it stays open as the chat continues and follows a running group.
- Each call is an entry in order: icon by kind, one-line title, status and duration. Expanding
  shows: for commands `$ command` and its output in monospace; for reads the path (click opens it
  in Files) and the text read; for edits a diff using the existing diff component; for fetches and
  searches the query and result text. Long output is clipped with "Show more" and a copy button.
- Width and open state are remembered like the other panels.

### 4. Status

- One status for the chat from state Kairo already has: **Working**, **Needs approval**, **Asking a
  question**, **Stopped**, **Failed**, or idle. Shown as a pill in the chat header and as a dot on
  the chat's sidebar row (chats have no dot today). The approval card stays where it is.
- Claude's own questions arrive through its permission flow; confirm how with a capture before
  building the "asking a question" state.

## Order of work

1. Capture and journal (migration 7, `AcpSession`, `AcpChats`, thread merge, fixture agent that
   emits full call sequences including a sub-agent). Record the real capture as a test fixture so
   grouping is tested against what the adapter really sends.
2. Grouping function and the chat rows, replacing the per-call lines.
3. The Activity panel with entries, formatting and diffs.
4. Status pill and sidebar dots.
5. Capture an edit (diff) and a Claude question, then fill in those entries.

Each step keeps `pnpm check`, `pnpm test` and `pnpm format:check` green and is verified in the
running app with the fixture agent, plus one real Claude run at the end.

## Not in scope

- Moving a conversation's history from one agent to another (a separate piece of work).
- Anything that starts or manages sub-agents. The agents do that; Kairo only shows it.
- The `kairo` tool server stays off by default and is not touched here.

## Open questions

1. The panel as a third tab in the existing right sidebar (assumed above), or a separate panel on
   the chat's own right side?
2. Show the agent's thinking text? Assumed no; it can go in the panel later.
3. Claude only for now (the only agent that chats). Other agents differ in `kind` and `content`,
   so each needs a capture before it is trusted.

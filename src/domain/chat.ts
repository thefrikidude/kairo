import type { ChatTask } from "./delegation.js";

/**
 * What a chat message is. Only `user`, `notice` and `switch` exist today; `agent`, `tool_call` and
 * `permission` are reserved for agents that speak ACP, so those can be stored without a migration.
 */
export type ChatEventKind = "user" | "agent" | "notice" | "switch" | "tool_call" | "permission";
export type ChatEvent = {
  id: string;
  kind: ChatEventKind;
  text: string;
  /** The agent selected when the event happened. */
  agentId?: string;
  createdAt: number;
};
/** What an agent is doing right now and has not finished: streamed text and a pending question. */
export type ChatLive = {
  busy: boolean;
  /** The agent process is still starting, which can take minutes the first time. */
  starting?: boolean;
  text: string;
  permission?: { id: string; title: string; options: { id: string; name: string; kind: string }[] };
  /** A question the agent put to the user through its `ask_user` tool; the next message answers it. */
  question?: { id: string; text: string; options?: string[] };
};
/** A slash command the agent offers, such as /compact. Sending "/name" as a message runs it. */
export type ChatCommand = { name: string; description: string; hint?: string };
/** A setting the agent lets you change in a chat, such as which model it uses. */
export type ChatConfigOption = {
  id: string;
  name: string;
  /** What the setting is for: "model", "mode", "thought_level" and so on. */
  category?: string;
  current: string;
  values: { value: string; name: string }[];
};
/**
 * A chat's saved history and its selected agent. The thread of a chat is its workspace's id.
 * `live` is not stored: it is present only while an agent is replying.
 */
export type ChatThread = {
  agentId?: string;
  events: ChatEvent[];
  live?: ChatLive;
  /** The agent's settings, once its process has started. Not stored. */
  config?: ChatConfigOption[];
  /** Slash commands the agent offers. Not stored. */
  commands?: ChatCommand[];
  /** Tasks this chat handed to child chats. */
  tasks?: ChatTask[];
};

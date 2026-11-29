import assert from "node:assert/strict";
import test from "node:test";
import type { TaskWorkspace } from "../../shared/api.js";
import { projectMatches, sidebarItems } from "./sidebar-model.js";

const item = (id: string, extra: Partial<TaskWorkspace> = {}) =>
  ({
    id,
    projectPath: "/private/var/repos/kairo",
    directory: `/tmp/${id}`,
    kind: "folder",
    managed: false,
    createdAt: 0,
    ...extra,
  }) as TaskWorkspace;

const activity: Record<string, number> = { ws: 30, pinnedWs: 10, chat: 40, pinnedChat: 5 };
const at = (entry: TaskWorkspace) => activity[entry.id] ?? 0;
const ids = (list: TaskWorkspace[]) => list.map((entry) => entry.id);

const groups = [
  {
    path: "/private/var/repos/kairo",
    workspaces: [item("ws"), item("pinnedWs", { pinned: true })],
  },
  { path: "/private/var/repos/other", workspaces: [] },
];
const chats = [
  item("chat", { projectPath: undefined }),
  item("pinnedChat", { projectPath: undefined, pinned: true }),
];

test("pinned chats lead the list under every filter they belong to", () => {
  assert.deepEqual(ids(sidebarItems(groups, chats, "all", at)), [
    "pinnedWs",
    "pinnedChat",
    "chat",
    "ws",
  ]);
  assert.deepEqual(ids(sidebarItems(groups, chats, "none", at)), ["pinnedChat", "chat"]);
  assert.deepEqual(ids(sidebarItems(groups, chats, "/private/var/repos/kairo", at)), [
    "pinnedWs",
    "ws",
  ]);
  assert.deepEqual(ids(sidebarItems(groups, chats, "/private/var/repos/other", at)), []);
});

test("archived and removed items stay out of the list", () => {
  const list = [...chats, item("gone", { projectPath: undefined, archivedAt: 1 })];
  assert.deepEqual(ids(sidebarItems([], list, "all", at)), ["pinnedChat", "chat"]);
});

test("project search matches the name, not the folders above it", () => {
  assert.equal(projectMatches("/private/var/repos/kairo", "kai"), true);
  assert.equal(projectMatches("/private/var/repos/kairo", "  KAI "), true);
  assert.equal(projectMatches("/private/var/repos/kairo", "var"), false);
  assert.equal(projectMatches("/private/var/repos/kairo", ""), true);
});

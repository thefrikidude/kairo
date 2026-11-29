import assert from "node:assert/strict";
import test from "node:test";
import type { TaskWorkspace } from "../../shared/api.js";
import { projectMatches, sidebarItems, recentProjects, shortParentPath } from "./sidebar-model.js";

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

test("projects are ordered by their latest chat, then newest added", () => {
  const times: Record<string, number> = { old: 1, fresh: 5, archived: 9, gone: 99 };
  const chat = (id: string, projectPath: string, extra = {}) => item(id, { projectPath, ...extra });
  const list = [
    chat("old", "/a"),
    chat("fresh", "/b"),
    chat("archived", "/c", { archivedAt: 1 }),
    chat("gone", "/a", { removedAt: 1 }),
  ];
  assert.deepEqual(
    recentProjects(["/a", "/b", "/c", "/empty-old", "/empty-new"], list, (c) => times[c.id]!),
    ["/c", "/b", "/a", "/empty-new", "/empty-old"],
  );
});

test("shortParentPath keeps home and shallow paths readable and condenses deep ones", () => {
  assert.equal(shortParentPath("/Users/alice/kairo"), "~");
  assert.equal(shortParentPath("/Users/alice/projects/kairo"), "~/projects");
  assert.equal(shortParentPath("/Users/alice/Computer-Science/projects/kairo"), "~/…/projects");
  assert.equal(shortParentPath("/opt/kairo"), "/opt");
  assert.equal(shortParentPath("/private/var/folders/8l/abc/T/tmp123/billing-api"), "…/tmp123");
});

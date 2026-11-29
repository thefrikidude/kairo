import type { TaskWorkspace } from "../../shared/api.js";

/** `"all"` shows everything, `"none"` shows chats outside any project, or a project path. */
export type ProjectFilter = "all" | "none" | string;

export const projectName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

/** Compact parent location for a folder, shortening the home directory and deep paths. */
export function shortParentPath(path: string): string {
  const parent = path.replace(/[\\/][^\\/]+[\\/]?$/, "").replace(/^\/(?:Users|home)\/[^/]+/, "~");
  if (!parent) return "";
  const parts = parent.split(/[\\/]/).filter(Boolean);
  if (parent.startsWith("~")) return parts.length <= 2 ? parent : `~/…/${parts.at(-1)}`;
  return parts.length <= 2 ? parent : `…/${parts.at(-1)}`;
}

/**
 * Whether a project matches the filter search. Only the name counts: every project shares
 * parent folders such as /Users or /private/var, so a short query would match them all.
 */
export function projectMatches(path: string, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return !needle || projectName(path).toLowerCase().includes(needle);
}

/** Every active chat the filter allows, pinned first, then most recent activity. */
export function sidebarItems(
  groups: { path: string; workspaces: TaskWorkspace[] }[],
  chats: TaskWorkspace[],
  filter: ProjectFilter,
  activityAt: (item: TaskWorkspace) => number,
): TaskWorkspace[] {
  const seen = new Set<string>();
  return [...groups.flatMap((group) => group.workspaces), ...chats]
    .filter((item) => {
      if (seen.has(item.id) || item.removedAt || item.archivedAt) return false;
      seen.add(item.id);
      if (filter === "all") return true;
      if (filter === "none") return !item.projectPath;
      return item.projectPath === filter;
    })
    .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || activityAt(b) - activityAt(a));
}

/**
 * Projects with the most recently active chat first. Archived chats still count; a project with
 * no chats follows, newest added first (`paths` is in the order they were added).
 */
export function recentProjects(
  paths: string[],
  chats: TaskWorkspace[],
  activityAt: (item: TaskWorkspace) => number,
): string[] {
  const latest = new Map<string, number>();
  for (const item of chats) {
    if (!item.projectPath || item.removedAt) continue;
    latest.set(item.projectPath, Math.max(latest.get(item.projectPath) ?? 0, activityAt(item)));
  }
  return [...paths].reverse().sort((a, b) => (latest.get(b) ?? 0) - (latest.get(a) ?? 0));
}

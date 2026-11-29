import type { TaskWorkspace } from "../../shared/api.js";

/** `"all"` shows everything, `"none"` shows chats outside any project, or a project path. */
export type ProjectFilter = "all" | "none" | string;

export const projectName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

/**
 * Whether a project matches the filter search. Only the name counts: every project shares
 * parent folders such as /Users or /private/var, so a short query would match them all.
 */
export function projectMatches(path: string, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return !needle || projectName(path).toLowerCase().includes(needle);
}

/** Every active workspace and chat the filter allows, pinned first, then most recent activity. */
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
      if (filter === "none") return !!item.chat;
      return !item.chat && item.repositoryPath === filter;
    })
    .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || activityAt(b) - activityAt(a));
}

import React, { useId, useMemo, useState } from "react";
import { Popover } from "radix-ui";
import {
  Check,
  Folder,
  FolderPlus,
  ListFilter,
  Plus,
  Search,
  SquareDashed,
  SquarePen,
} from "lucide-react";
import type { DesktopBootstrap, TaskWorkspace } from "../../shared/api.js";
import { Icon } from "./chrome.js";
import { Button } from "./components/ui/button.js";
import type { ContextAction } from "./context-menu.js";
import { useListbox } from "./listbox.js";
import { cn } from "./lib/utils.js";
import {
  projectMatches,
  projectName as name,
  sidebarItems,
  type ProjectFilter,
} from "./sidebar-model.js";

/** Two-letter monogram for a project name: word initials when split, else first and last letter. */
export function projectMonogram(label: string): string {
  const parts = label.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0]![0]}${parts[1]![0]}`.toUpperCase();
  const clean = label.replace(/[^a-z0-9]/gi, "");
  if (clean.length >= 2) return `${clean[0]}${clean.at(-1)}`.toUpperCase();
  return (clean || label.slice(0, 2) || "?").toUpperCase();
}

const monogramTones = [
  "bg-foreground/10 text-foreground/85",
  "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  "bg-sky-500/15 text-sky-700 dark:text-sky-400",
  "bg-violet-500/15 text-violet-700 dark:text-violet-400",
  "bg-rose-500/15 text-rose-700 dark:text-rose-400",
];

export function monogramTone(label: string): string {
  let hash = 0;
  for (let i = 0; i < label.length; i++) hash = (hash * 31 + label.charCodeAt(i)) >>> 0;
  return monogramTones[hash % monogramTones.length]!;
}

const filterStorageKey = "kairo.sidebar.projectFilter";

function loadFilter(): ProjectFilter {
  try {
    const value = localStorage.getItem(filterStorageKey);
    return value && value.trim() ? value : "all";
  } catch {
    return "all";
  }
}

export function Sidebar({
  hidden,
  pending,
  state,
  groups,
  chats,
  activityAt,
  renderWorkspace,
  menuHandlers,
  projectActions,
  action,
  createChat,
  onSearch,
  setWorkspaceDialog,
  setOperationId,
  setSettings,
}: {
  hidden: boolean;
  pending: boolean;
  state?: DesktopBootstrap;
  groups: { path: string; workspaces: TaskWorkspace[] }[];
  chats: TaskWorkspace[];
  /** Latest activity timestamp (ms) for a workspace, used to order the flat list newest first. */
  activityAt(item: TaskWorkspace): number;
  renderWorkspace(item: TaskWorkspace): React.JSX.Element;
  menuHandlers(label: string, actions: ContextAction[]): React.HTMLAttributes<HTMLElement>;
  projectActions(path: string): ContextAction[];
  action(operation: () => Promise<DesktopBootstrap | undefined>): Promise<void>;
  /** Starts a chat on this computer right away. */
  createChat(): void;
  onSearch(): void;
  setWorkspaceDialog(path: string): void;
  setOperationId(id: string): void;
  setSettings(open: boolean): void;
}): React.JSX.Element {
  const [projectFilter, setProjectFilter] = useState<ProjectFilter>(loadFilter);
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterQuery, setFilterQuery] = useState("");
  const listbox = useListbox();
  const listboxId = useId();
  const optionId = (key: string) => `${listboxId}-${key}`;

  const selectFilter = (next: ProjectFilter) => {
    setProjectFilter(next);
    setFilterOpen(false);
    setFilterQuery("");
    listbox.setActiveId(undefined);
    try {
      if (next === "all") localStorage.removeItem(filterStorageKey);
      else localStorage.setItem(filterStorageKey, next);
    } catch {
      /* filtering still works without saved state */
    }
  };

  // Fall back to all projects if a filtered project was removed.
  const effectiveFilter: ProjectFilter =
    projectFilter === "all" ||
    projectFilter === "none" ||
    groups.some((group) => group.path === projectFilter)
      ? projectFilter
      : "all";

  const needle = filterQuery.trim().toLowerCase();
  const filteredProjects = useMemo(
    () => groups.filter((group) => projectMatches(group.path, needle)),
    [groups, needle],
  );
  const showAllOption = !needle || "all projects".includes(needle);
  const showNoProjectOption = !needle || "no project this computer".includes(needle);
  const filteredProjectName =
    effectiveFilter !== "all" && effectiveFilter !== "none" ? name(effectiveFilter) : undefined;

  const visibleItems = useMemo(
    () => sidebarItems(groups, chats, effectiveFilter, activityAt),
    [groups, chats, effectiveFilter, activityAt],
  );

  const pendingOperations = (state?.operations ?? []).filter((op) => {
    if (op.workspaceId || op.phase === "ready") return false;
    if (effectiveFilter === "all") return true;
    if (effectiveFilter === "none") return false;
    return op.repositoryPath === effectiveFilter;
  });

  /** Flat list with delegated child tasks nested cleanly beneath their parent card. */
  const nested = (list: TaskWorkspace[]) =>
    list
      .filter((item) => !item.parentChatId || !list.some((other) => other.id === item.parentChatId))
      .map((item) => {
        // Tasks read in the order they were started, not newest first like the list around them.
        const tasks = list
          .filter((other) => other.parentChatId === item.id)
          .sort((a, b) => a.createdAt - b.createdAt);
        return (
          <div key={item.id} role="listitem" className="flex flex-col gap-1">
            {renderWorkspace(item)}
            {tasks.length > 0 && (
              <div
                className="task-tree"
                role="list"
                aria-label={`Tasks of ${item.name ?? "this workspace"}`}
              >
                {tasks.map((task) => (
                  <div key={task.id} role="listitem" className="flex flex-col">
                    {renderWorkspace(task)}
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      });

  const toolbarIcon =
    "size-7 shrink-0 rounded-md p-0 text-muted-foreground hover:bg-[var(--sidebar-row-hover)] hover:text-foreground";

  return (
    <aside className="sidebar" aria-label="Workspaces" hidden={hidden}>
      <div className="sidebar-header" />
      <nav className="sidebar-nav" aria-label="Quick actions">
        <Button
          variant="ghost"
          className="h-8 min-w-0 flex-1 justify-start gap-2 rounded-lg px-2 text-sm font-normal text-muted-foreground hover:bg-[var(--sidebar-row-hover)] hover:text-foreground"
          onClick={onSearch}
        >
          <Search className="size-4 shrink-0" aria-hidden="true" />
          <span className="truncate">Search</span>
        </Button>
        <div className="flex shrink-0 items-center gap-0.5">
          <Popover.Root
            open={filterOpen}
            onOpenChange={(next) => {
              setFilterOpen(next);
              if (!next) {
                setFilterQuery("");
                listbox.setActiveId(undefined);
              }
            }}
          >
            <Popover.Trigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className={cn(
                  toolbarIcon,
                  effectiveFilter !== "all" && "bg-[var(--sidebar-row-hover)] text-foreground",
                )}
                aria-label="Filter by project"
                title={
                  filteredProjectName
                    ? `Filtered: ${filteredProjectName}`
                    : effectiveFilter === "none"
                      ? "Filtered: No project"
                      : "Filter by project"
                }
              >
                {filteredProjectName ? (
                  <span
                    className={cn(
                      "inline-flex size-5 items-center justify-center rounded text-[10px] font-semibold tracking-tight",
                      monogramTone(filteredProjectName),
                    )}
                  >
                    {projectMonogram(filteredProjectName)}
                  </span>
                ) : effectiveFilter === "none" ? (
                  <SquareDashed className="size-4" aria-hidden="true" />
                ) : (
                  <ListFilter className="size-4" aria-hidden="true" />
                )}
              </Button>
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Content
                side="bottom"
                align="start"
                sideOffset={6}
                className="dropdown-glass z-50 w-64 overflow-hidden rounded-xl text-popover-foreground data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95"
              >
                <div className="flex h-9 items-center gap-2 border-b border-border px-3">
                  <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <input
                    type="text"
                    role="combobox"
                    aria-label="Search projects"
                    aria-expanded="true"
                    aria-controls={listboxId}
                    aria-autocomplete="list"
                    aria-activedescendant={listbox.activeId}
                    placeholder="Search projects…"
                    autoFocus
                    value={filterQuery}
                    onChange={(event) => {
                      setFilterQuery(event.target.value);
                      listbox.setActiveId(undefined);
                    }}
                    onKeyDown={(event) => {
                      listbox.onKeyDown(event);
                      if (event.defaultPrevented || event.key !== "Enter") return;
                      event.preventDefault();
                      if (filteredProjects[0]) selectFilter(filteredProjects[0].path);
                      else if (showAllOption) selectFilter("all");
                      else if (showNoProjectOption) selectFilter("none");
                    }}
                    className="w-full min-w-0 border-0 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground/70"
                  />
                </div>
                <div
                  ref={listbox.listRef}
                  id={listboxId}
                  role="listbox"
                  aria-label="Filter projects"
                  className="flex max-h-72 flex-col gap-0.5 overflow-y-auto p-1.5"
                >
                  {showAllOption && (
                    <button
                      type="button"
                      role="option"
                      id={optionId("all")}
                      tabIndex={-1}
                      aria-selected={effectiveFilter === "all"}
                      onClick={() => selectFilter("all")}
                      className={cn(
                        "flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors outline-none hover:bg-accent focus-visible:bg-accent",
                        listbox.activeId === optionId("all") && "bg-accent",
                        effectiveFilter === "all"
                          ? "bg-foreground/[0.08] font-medium text-foreground"
                          : "text-foreground/90",
                      )}
                    >
                      <Folder
                        className="size-4 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <span className="min-w-0 flex-1 truncate">All projects</span>
                      {effectiveFilter === "all" && (
                        <Check className="size-3.5 shrink-0 text-foreground" aria-hidden="true" />
                      )}
                    </button>
                  )}
                  {filteredProjects.map((group) => {
                    const label = name(group.path);
                    const selected = effectiveFilter === group.path;
                    const id = optionId(`project-${groups.indexOf(group)}`);
                    return (
                      <div
                        key={group.path}
                        role="none"
                        className={cn(
                          "group flex items-center gap-1 rounded-lg transition-colors hover:bg-accent",
                          selected && "bg-foreground/[0.08]",
                          listbox.activeId === id && "bg-accent",
                        )}
                        {...menuHandlers(`${label} project actions`, projectActions(group.path))}
                      >
                        <button
                          type="button"
                          role="option"
                          id={id}
                          tabIndex={-1}
                          aria-selected={selected}
                          title={group.path}
                          onClick={() => selectFilter(group.path)}
                          className={cn(
                            "flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 py-1.5 pl-2.5 text-left text-[13px] outline-none",
                            selected ? "font-medium text-foreground" : "text-foreground/90",
                          )}
                        >
                          <span
                            className={cn(
                              "inline-flex size-5 shrink-0 items-center justify-center rounded text-[10px] font-semibold tracking-tight",
                              monogramTone(label),
                            )}
                            aria-hidden="true"
                          >
                            {projectMonogram(label)}
                          </span>
                          <span className="min-w-0 flex-1 truncate">{label}</span>
                          {selected && (
                            <Check
                              className="size-3.5 shrink-0 text-foreground"
                              aria-hidden="true"
                            />
                          )}
                        </button>
                        <button
                          type="button"
                          aria-label={`New workspace in ${label}`}
                          title={`New workspace in ${label}`}
                          disabled={pending}
                          onClick={(event) => {
                            event.stopPropagation();
                            setFilterOpen(false);
                            setWorkspaceDialog(group.path);
                          }}
                          className="mr-1 inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-foreground/10 hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
                        >
                          <Plus className="size-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    );
                  })}
                  {showNoProjectOption && (
                    <button
                      type="button"
                      role="option"
                      id={optionId("none")}
                      tabIndex={-1}
                      aria-selected={effectiveFilter === "none"}
                      onClick={() => selectFilter("none")}
                      className={cn(
                        "flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors outline-none hover:bg-accent focus-visible:bg-accent",
                        listbox.activeId === optionId("none") && "bg-accent",
                        effectiveFilter === "none"
                          ? "bg-foreground/[0.08] font-medium text-foreground"
                          : "text-foreground/90",
                      )}
                    >
                      <SquareDashed
                        className="size-4 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <span className="min-w-0 flex-1 truncate">No project</span>
                      {effectiveFilter === "none" && (
                        <Check className="size-3.5 shrink-0 text-foreground" aria-hidden="true" />
                      )}
                    </button>
                  )}
                  {!showAllOption && !filteredProjects.length && !showNoProjectOption && (
                    <p className="m-0 px-2.5 py-4 text-center text-xs text-muted-foreground">
                      No projects match.
                    </p>
                  )}
                </div>
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root>
          <Button
            variant="ghost"
            size="icon"
            className={toolbarIcon}
            aria-label="Add folder"
            title="Add folder"
            disabled={pending}
            onClick={() => void action(() => window.kairo.openWorkspace())}
          >
            <FolderPlus className="size-4" aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className={toolbarIcon}
            aria-label={
              filteredProjectName ? `New workspace in ${filteredProjectName}` : "New chat"
            }
            title={filteredProjectName ? `New workspace in ${filteredProjectName}` : "New chat"}
            disabled={pending}
            onClick={() => {
              if (filteredProjectName) setWorkspaceDialog(effectiveFilter);
              else createChat();
            }}
          >
            <SquarePen className="size-4" aria-hidden="true" />
          </Button>
        </div>
      </nav>
      <div className="sidebar-list flex flex-col gap-1 pt-1">
        <div className="flex flex-col gap-1" role="list" aria-label="Chats">
          {pendingOperations.map((op) => {
            const projectLabel = name(op.repositoryPath);
            return (
              <div key={op.id} role="listitem" className="flex flex-col">
                <button
                  type="button"
                  className="session-row workspace-card-op flex flex-col gap-1 rounded-[10px] px-2.5 py-2.5 text-left transition-colors hover:bg-[var(--sidebar-row-hover)]"
                  onClick={() => {
                    setOperationId(op.id);
                    setSettings(false);
                  }}
                >
                  <span className="flex items-center justify-between gap-2 text-xs">
                    <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                      <span
                        className={cn(
                          "inline-flex size-4 shrink-0 items-center justify-center rounded text-[9px] font-semibold tracking-tight",
                          monogramTone(projectLabel),
                        )}
                        aria-hidden="true"
                      >
                        {projectMonogram(projectLabel)}
                      </span>
                      <span className="truncate">{projectLabel}</span>
                    </span>
                    <span className="shrink-0 text-[11px] text-muted-foreground">{op.phase}</span>
                  </span>
                  <span className="truncate text-[13.5px] font-medium text-foreground">
                    {op.name}
                  </span>
                </button>
              </div>
            );
          })}
          {nested(visibleItems)}
        </div>
        {!visibleItems.length && !pendingOperations.length && (
          <div className="flex flex-col gap-1 px-2 py-4 text-xs text-muted-foreground">
            {filteredProjectName ? (
              <button
                type="button"
                className="text-left hover:text-foreground"
                disabled={pending}
                onClick={() => setWorkspaceDialog(effectiveFilter)}
              >
                No chats in {filteredProjectName}. Start one…
              </button>
            ) : (
              <button
                type="button"
                className="text-left hover:text-foreground"
                disabled={pending}
                onClick={() => void action(() => window.kairo.openWorkspace())}
              >
                Open a folder or start a new chat
              </button>
            )}
          </div>
        )}
      </div>
      <Button
        variant="ghost"
        className="settings-link h-9 w-full justify-start bg-[var(--sidebar)] px-2.5 font-normal text-muted-foreground hover:bg-[var(--hover)]"
        onClick={() => setSettings(true)}
      >
        <Icon name="settings" /> Settings
      </Button>
    </aside>
  );
}

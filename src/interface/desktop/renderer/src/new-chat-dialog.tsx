import React, { useEffect, useRef, useState } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import {
  CornerDownLeft,
  FolderOpen,
  GitBranchPlus,
  Loader2,
  Search,
  SquareDashed,
  X,
} from "lucide-react";
import { Dialog, DialogContent } from "./components/ui/dialog.js";
import { cn } from "./lib/utils.js";
import { monogramTone, projectMonogram } from "./sidebar.js";
import { projectMatches, projectName, shortParentPath } from "./sidebar-model.js";

const mac = navigator.userAgent.includes("Mac");
const mod = mac ? "⌘" : "Ctrl ";

type Row = { kind: "folder"; path: string } | { kind: "none" } | { kind: "browse" };

const rowKey = (item: Row) => (item.kind === "folder" ? item.path : item.kind);

/** Asks where a new chat should run, before the chat exists. */
export function NewChatDialog({
  folders,
  current,
  error,
  pending,
  onOpen,
  onNoProject,
  onBrowse,
  close,
}: {
  /** Most recently used first. */
  folders: string[];
  /** The project the user is in; it leads the list so Enter starts another chat there. */
  current?: string;
  error?: string;
  pending: boolean;
  onOpen(path: string, worktree: boolean): void;
  onNoProject(): void;
  onBrowse(): void;
  close(): void;
}): React.JSX.Element {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [choosing, setChoosing] = useState<string>();
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);

  const ordered = [
    ...folders.filter((path) => path === current),
    ...folders.filter((path) => path !== current),
  ];
  const matches = ordered.filter((path) => projectMatches(path, query));
  const rows: Row[] = [
    ...matches.map((path): Row => ({ kind: "folder", path })),
    { kind: "none" },
    { kind: "browse" },
  ];
  const selected = Math.min(active, rows.length - 1);
  const hasFolderSection = matches.length > 0 || Boolean(query.trim());

  useEffect(() => {
    if (!pending) setChoosing(undefined);
  }, [pending]);

  useEffect(() => {
    list.current?.querySelector("[data-active=true]")?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);

  const choose = (row: Row | undefined, worktree = false) => {
    if (!row || pending) return;
    setChoosing(rowKey(row));
    if (row.kind === "folder") onOpen(row.path, worktree);
    else if (row.kind === "none") onNoProject();
    else onBrowse();
  };

  const renderRow = (item: Row, index: number) => {
    const key = rowKey(item);
    const path = item.kind === "folder" ? item.path : undefined;
    const label = path ? projectName(path) : item.kind === "none" ? "No project" : "Open folder…";
    const subtitle = path
      ? shortParentPath(path)
      : item.kind === "none"
        ? "Scratch chat"
        : undefined;
    const highlighted = selected === index;
    const busy = pending && choosing === key;

    return (
      <div
        key={key}
        className={cn(
          "flex shrink-0 items-center gap-1 rounded-[10px] pr-2.5 transition-colors duration-100",
          highlighted && "bg-foreground/[0.06] dark:bg-foreground/[0.08]",
        )}
        data-active={highlighted}
        onMouseMove={() => {
          if (active !== index) setActive(index);
        }}
      >
        <button
          id={`new-chat-option-${index}`}
          type="button"
          role="option"
          aria-selected={highlighted}
          title={path}
          disabled={pending}
          className="flex h-10 min-w-0 flex-1 items-center gap-3 px-2.5 text-left"
          onClick={(event) => choose(item, event.metaKey || event.ctrlKey)}
        >
          <span
            className={cn(
              "flex size-6 shrink-0 items-center justify-center rounded-[7px] text-[10px] font-semibold tracking-tight ring-1 ring-inset",
              path
                ? cn(monogramTone(label), "ring-foreground/[0.06]")
                : "bg-foreground/[0.05] text-muted-foreground ring-foreground/[0.07]",
            )}
            aria-hidden="true"
          >
            {path ? (
              projectMonogram(label)
            ) : item.kind === "none" ? (
              <SquareDashed className="size-3.5" />
            ) : (
              <FolderOpen className="size-3.5" />
            )}
          </span>
          <span className="flex min-w-0 flex-1 items-baseline gap-2">
            <span
              className={cn(
                "max-w-[65%] shrink-0 truncate text-[13.5px] tracking-[-0.005em]",
                highlighted ? "font-medium text-foreground" : "text-foreground/90",
              )}
            >
              {label}
            </span>
            {subtitle && (
              <span className="min-w-0 truncate text-xs text-muted-foreground/55">{subtitle}</span>
            )}
          </span>
        </button>
        {busy ? (
          <Loader2
            className="mr-0.5 size-3.5 shrink-0 animate-spin text-muted-foreground"
            aria-hidden="true"
          />
        ) : (
          highlighted && (
            <>
              {path && (
                <button
                  type="button"
                  aria-label={`New chat in a new worktree of ${label}`}
                  title={`New Git worktree (${mod}↵)`}
                  disabled={pending}
                  className="flex h-6 shrink-0 items-center gap-1 rounded-md bg-foreground/[0.07] px-2 text-[11.5px] font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.14] hover:text-foreground"
                  onClick={() => choose(item, true)}
                >
                  <GitBranchPlus className="size-3" aria-hidden="true" />
                  <span>Worktree</span>
                </button>
              )}
              <CornerDownLeft
                className="ml-1 size-3.5 shrink-0 text-muted-foreground/55"
                aria-hidden="true"
              />
            </>
          )
        )}
      </div>
    );
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !pending && close()}>
      <DialogContent
        aria-describedby={undefined}
        className="top-[18vh] flex max-h-[calc(100vh-24vh)] w-[min(480px,calc(100vw-32px))] translate-y-0 flex-col overflow-hidden rounded-2xl border border-[var(--dialog-border)] bg-[color-mix(in_srgb,var(--popover)_92%,transparent)] shadow-[var(--dialog-shadow)] backdrop-blur-xl"
      >
        <DialogPrimitive.Title className="sr-only">New chat</DialogPrimitive.Title>
        <label className="flex h-12 shrink-0 items-center gap-3 border-b border-border/80 px-4">
          <Search className="size-4 shrink-0 text-muted-foreground/75" aria-hidden="true" />
          <input
            ref={input}
            autoFocus
            className="min-w-0 flex-1 border-0 bg-transparent p-0 text-[14.5px] tracking-[-0.01em] text-foreground outline-none placeholder:text-muted-foreground/60"
            role="combobox"
            aria-label="Search folders"
            aria-expanded="true"
            aria-controls="new-chat-options"
            aria-activedescendant={`new-chat-option-${selected}`}
            placeholder="New chat in…"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              const command = mac ? event.metaKey : event.ctrlKey;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const step = event.key === "ArrowDown" ? 1 : -1;
                setActive((selected + step + rows.length) % rows.length);
              } else if (event.key === "Enter") {
                event.preventDefault();
                choose(rows[selected], command);
              } else if (command && /^[1-9]$/.test(event.key)) {
                const path = matches[Number(event.key) - 1];
                if (!path) return;
                event.preventDefault();
                choose({ kind: "folder", path });
              }
            }}
          />
          {query && (
            <button
              type="button"
              aria-label="Clear search"
              className="flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground/70 hover:bg-foreground/10 hover:text-foreground"
              onClick={() => {
                setQuery("");
                setActive(0);
                input.current?.focus();
              }}
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          )}
        </label>
        {error && (
          <p
            role="alert"
            className="m-0 border-b border-border/80 bg-destructive/10 px-4 py-2 text-xs text-destructive"
          >
            {error}
          </p>
        )}
        <div
          id="new-chat-options"
          role="listbox"
          aria-label="Folders"
          className="flex min-h-0 flex-1 flex-col"
        >
          {hasFolderSection && (
            <div
              ref={list}
              data-scroll=""
              className="flex max-h-[min(19rem,46vh)] flex-col gap-0.5 overflow-y-auto p-2"
            >
              {rows.slice(0, matches.length).map(renderRow)}
              {!matches.length && query.trim() && (
                <p className="m-0 px-2.5 py-5 text-center text-xs text-muted-foreground">
                  No matching folders
                </p>
              )}
            </div>
          )}
          {/* Always in view, however long the folder list is. */}
          <div
            className={cn(
              "flex shrink-0 flex-col gap-0.5 p-2",
              hasFolderSection && "border-t border-border/80",
            )}
          >
            {rows
              .slice(matches.length)
              .map((item, index) => renderRow(item, matches.length + index))}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

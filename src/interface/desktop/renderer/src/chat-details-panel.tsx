import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Popover } from "radix-ui";
import {
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  ExternalLink,
  FileDiff,
  GitBranch,
  GitBranchPlus,
  GitCommitHorizontal,
  GitPullRequest,
  Loader2,
  Monitor,
  Play,
  Plus,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type {
  DesktopBootstrap,
  ProjectPreferences,
  ProjectScript,
  TaskWorkspace,
  WorkspaceDetails,
} from "../../shared/api.js";
import { Button } from "./components/ui/button.js";
import { Input } from "./components/ui/input.js";
import { cn } from "./lib/utils.js";

const isMac = navigator.userAgent.includes("Mac");

const rowButton =
  "flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-[13px] text-foreground/90 transition-colors hover:bg-[var(--sidebar-row-hover)] hover:text-foreground disabled:pointer-events-none disabled:opacity-45";

type GitForm = "commit" | "pr";

/**
 * Slim inspector beside the chat collecting environment, editor, project scripts, Git actions,
 * diff stats, and agent lineage for the active chat's folder.
 */
export function ChatDetailsPanel({
  workspace,
  pending,
  onBootstrap,
  onOpenReview,
  onNewWorktree,
  onRunScript,
  onOpenChat,
  onOpenSession,
}: {
  workspace: TaskWorkspace;
  pending: boolean;
  onBootstrap(value: DesktopBootstrap): void;
  onOpenReview(): void;
  onNewWorktree(projectPath: string): void;
  onRunScript(script: ProjectScript): Promise<void>;
  onOpenChat(chatId: string): void;
  onOpenSession(sessionId: string): void;
}): React.JSX.Element {
  const [details, setDetails] = useState<WorkspaceDetails>();
  const [prefs, setPrefs] = useState<ProjectPreferences>();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState<{ text: string; url?: string }>();

  // Branch picker popover state
  const [branchOpen, setBranchOpen] = useState(false);
  const [branchQuery, setBranchQuery] = useState("");

  // Git actions menu and inline commit / PR forms
  const [gitMenuOpen, setGitMenuOpen] = useState(false);
  const [gitForm, setGitForm] = useState<GitForm>();
  const [commitMessage, setCommitMessage] = useState("");
  const [prTitle, setPrTitle] = useState("");
  const [prDraft, setPrDraft] = useState(false);

  // Project scripts inline creator
  const [addingScript, setAddingScript] = useState(false);
  const [scriptName, setScriptName] = useState("");
  const [scriptCommand, setScriptCommand] = useState("");

  // Lineage disclosure
  const [lineageOpen, setLineageOpen] = useState(false);

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const refreshDetails = useCallback(async () => {
    try {
      const value = await window.kairo.workspaceDetails(workspace.id);
      if (mounted.current) setDetails(value);
    } catch {
      /* Keep the last known snapshot when a transient poll fails. */
    }
  }, [workspace.id]);

  // Poll live details while the panel is visible (pauses when tab/window is hidden).
  useEffect(() => {
    let disposed = false;
    setDetails(undefined);
    setError("");
    setNotice(undefined);
    setGitForm(undefined);
    setAddingScript(false);
    setBranchOpen(false);
    const load = async () => {
      if (disposed || document.hidden) return;
      try {
        const value = await window.kairo.workspaceDetails(workspace.id);
        if (!disposed) setDetails(value);
      } catch (cause) {
        if (!disposed) setError(cause instanceof Error ? cause.message : String(cause));
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 3000);
    const onVisible = () => {
      if (!document.hidden) void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [workspace.id]);

  // Load project scripts whenever the chat's project changes.
  useEffect(() => {
    let disposed = false;
    setPrefs(undefined);
    if (!workspace.projectPath) return;
    void window.kairo
      .projectPreferences(workspace.projectPath)
      .then((value) => {
        if (!disposed) setPrefs(value);
      })
      .catch(() => {});
    return () => {
      disposed = true;
    };
  }, [workspace.projectPath]);

  const scripts = prefs?.scripts ?? [];
  const lineage = details?.lineage ?? [];
  const failedLineage = useMemo(
    () => lineage.filter((item) => item.status === "failed").length,
    [lineage],
  );

  const trimmedBranchQuery = branchQuery.trim();
  const filteredBranches = useMemo(() => {
    const all = details?.branches ?? [];
    if (!trimmedBranchQuery) return all;
    const needle = trimmedBranchQuery.toLowerCase();
    return all.filter((branch) => branch.toLowerCase().includes(needle));
  }, [details?.branches, trimmedBranchQuery]);

  const canCreateBranch =
    Boolean(trimmedBranchQuery) &&
    !trimmedBranchQuery.startsWith("-") &&
    !(details?.branches ?? []).includes(trimmedBranchQuery);

  const runAction = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setError("");
    setNotice(undefined);
    try {
      await fn();
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (mounted.current) setBusy(undefined);
    }
  };

  const handleOpenCursor = () =>
    void runAction("cursor", async () => {
      await window.kairo.openInCursor(workspace.id);
    });

  const handleSaveScript = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!workspace.projectPath) return;
    const name = scriptName.trim();
    const command = scriptCommand.trim();
    if (!name || !command) {
      setError("Enter both a script name and a command.");
      return;
    }
    await runAction("save-script", async () => {
      const base = prefs ?? {
        repositoryPath: workspace.projectPath!,
        setupScript: "",
        copyPaths: [],
      };
      const next: ProjectPreferences = {
        ...base,
        scripts: [...(base.scripts ?? []), { id: crypto.randomUUID(), name, command }],
      };
      const saved = await window.kairo.projectPreferences(workspace.projectPath!, next);
      if (mounted.current) {
        setPrefs(saved);
        setScriptName("");
        setScriptCommand("");
        setAddingScript(false);
      }
    });
  };

  const handleDeleteScript = (id: string) => {
    if (!workspace.projectPath || !prefs) return;
    void runAction("delete-script", async () => {
      const next: ProjectPreferences = {
        ...prefs,
        scripts: (prefs.scripts ?? []).filter((entry) => entry.id !== id),
      };
      const saved = await window.kairo.projectPreferences(workspace.projectPath!, next);
      if (mounted.current) setPrefs(saved);
    });
  };

  const handleSwitchBranch = (branch: string, create = false) =>
    void runAction("branch", async () => {
      const next = await window.kairo.switchBranch(workspace.id, branch, create);
      onBootstrap(next);
      await refreshDetails();
      if (mounted.current) {
        setBranchOpen(false);
        setBranchQuery("");
        setNotice({ text: create ? `Created and switched to ${branch}` : `Switched to ${branch}` });
      }
    });

  const handleCommit = async (andPush: boolean) => {
    const text = commitMessage.trim();
    if (!text) {
      setError("Enter a commit message.");
      return;
    }
    await runAction("commit", async () => {
      const committed = await window.kairo.commitChanges(workspace.id, text);
      if (andPush) {
        const pushed = await window.kairo.pushBranch(workspace.id);
        await refreshDetails();
        if (mounted.current) {
          setCommitMessage("");
          setGitForm(undefined);
          setNotice({ text: `Committed ${committed.commit} and pushed ${pushed.branch}` });
        }
        return;
      }
      await refreshDetails();
      if (mounted.current) {
        setCommitMessage("");
        setGitForm(undefined);
        setNotice({ text: `Committed ${committed.commit}` });
      }
    });
  };

  const handlePush = () =>
    void runAction("push", async () => {
      const pushed = await window.kairo.pushBranch(workspace.id);
      await refreshDetails();
      if (mounted.current) setNotice({ text: `Pushed ${pushed.branch} to ${pushed.remote}` });
    });

  const handleCreatePr = async (event: React.FormEvent) => {
    event.preventDefault();
    await runAction("pr", async () => {
      const created = await window.kairo.createPullRequest(workspace.id, {
        title: prTitle.trim() || undefined,
        draft: prDraft,
      });
      await refreshDetails();
      if (mounted.current) {
        setPrTitle("");
        setPrDraft(false);
        setGitForm(undefined);
        setNotice({ text: "Pull request opened", url: created.url });
      }
    });
  };

  const hasChanges =
    Boolean(details?.dirty) ||
    (details?.filesChanged ?? 0) > 0 ||
    (details?.insertions ?? 0) > 0 ||
    (details?.deletions ?? 0) > 0;

  return (
    <aside
      id="chat-details-panel"
      aria-label="Chat details"
      className="chat-details-panel flex w-[288px] shrink-0 min-h-0 flex-col overflow-y-auto px-4 pt-3 pb-4"
    >
      <div className="flex flex-col rounded-2xl border border-border bg-card p-2.5 text-foreground">
        {/* Environment, Editor & Project Scripts */}
        <div className="flex flex-col gap-0.5">
          <div
            className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-[13px]"
            title={workspace.directory}
          >
            <span className="flex min-w-0 items-center gap-2.5">
              <Monitor className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="truncate text-foreground/90">
                {details?.hostName ?? workspace.hostId ?? "local"}
              </span>
              {workspace.kind === "worktree" && (
                <span className="shrink-0 rounded bg-foreground/[0.07] px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground">
                  worktree
                </span>
              )}
            </span>
            {details?.git && workspace.projectPath && (
              <button
                type="button"
                aria-label="New worktree"
                title="New chat in a new Git worktree"
                disabled={pending || Boolean(busy)}
                onClick={() => onNewWorktree(workspace.projectPath!)}
                className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-[var(--sidebar-row-hover)] hover:text-foreground"
              >
                <GitBranchPlus className="size-3.5" aria-hidden="true" />
              </button>
            )}
          </div>

          {isMac && (
            <button
              type="button"
              className={rowButton}
              disabled={pending || Boolean(busy)}
              onClick={handleOpenCursor}
            >
              <Code2 className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">Open in Cursor</span>
              {busy === "cursor" && (
                <Loader2
                  className="size-3.5 shrink-0 animate-spin text-muted-foreground"
                  aria-hidden="true"
                />
              )}
            </button>
          )}

          {workspace.projectPath && (
            <>
              {scripts.map((script) => (
                <div
                  key={script.id}
                  className="group flex items-center gap-1 rounded-lg transition-colors hover:bg-[var(--sidebar-row-hover)]"
                >
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 items-center gap-2.5 px-2 py-1.5 text-left text-[13px] text-foreground/90 hover:text-foreground"
                    title={script.command}
                    disabled={pending || Boolean(busy)}
                    onClick={() => void runAction(`script:${script.id}`, () => onRunScript(script))}
                  >
                    <Play className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">{script.name}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={`Remove script ${script.name}`}
                    title={`Remove ${script.name}`}
                    disabled={pending || Boolean(busy)}
                    onClick={() => handleDeleteScript(script.id)}
                    className="mr-1 flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-foreground/10 hover:text-destructive group-hover:opacity-100 focus-visible:opacity-100"
                  >
                    <Trash2 className="size-3" aria-hidden="true" />
                  </button>
                </div>
              ))}

              {addingScript ? (
                <form
                  onSubmit={(event) => void handleSaveScript(event)}
                  className="mt-1 flex flex-col gap-1.5 rounded-xl border border-border bg-background/60 p-2"
                >
                  <Input
                    autoFocus
                    aria-label="Script name"
                    placeholder="Name (e.g. Dev server)"
                    className="h-7 text-xs"
                    maxLength={80}
                    value={scriptName}
                    onChange={(event) => setScriptName(event.target.value)}
                  />
                  <Input
                    aria-label="Script command"
                    placeholder="Command (e.g. pnpm dev)"
                    className="h-7 font-mono text-xs"
                    maxLength={4000}
                    value={scriptCommand}
                    onChange={(event) => setScriptCommand(event.target.value)}
                  />
                  <div className="flex items-center justify-end gap-1.5 pt-0.5">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2 text-xs"
                      disabled={busy === "save-script"}
                      onClick={() => {
                        setAddingScript(false);
                        setScriptName("");
                        setScriptCommand("");
                      }}
                    >
                      Cancel
                    </Button>
                    <Button
                      type="submit"
                      size="sm"
                      className="primary h-6 px-2.5 text-xs"
                      disabled={
                        busy === "save-script" || !scriptName.trim() || !scriptCommand.trim()
                      }
                    >
                      Save
                    </Button>
                  </div>
                </form>
              ) : (
                <button
                  type="button"
                  className={cn(rowButton, "text-muted-foreground")}
                  disabled={pending || Boolean(busy)}
                  onClick={() => {
                    setError("");
                    setAddingScript(true);
                  }}
                >
                  <Plus className="size-4 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">Add project script</span>
                </button>
              )}
            </>
          )}
        </div>

        {/* Git section: hidden for folders that are not Git repositories */}
        {details?.git && (
          <div className="mt-2.5 flex flex-col gap-0.5 border-t border-border pt-2.5">
            {/* Branch picker */}
            <Popover.Root
              open={branchOpen}
              onOpenChange={(next) => {
                setBranchOpen(next);
                if (!next) setBranchQuery("");
              }}
            >
              <Popover.Trigger asChild>
                <button
                  type="button"
                  aria-label="Switch branch"
                  className={rowButton}
                  disabled={pending || Boolean(busy)}
                >
                  <GitBranch className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                    {details.detached
                      ? `detached · ${details.branch ?? "HEAD"}`
                      : (details.branch ?? "HEAD")}
                  </span>
                  {(details.ahead > 0 || details.behind > 0) && (
                    <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                      {details.ahead > 0 ? `↑${details.ahead}` : ""}
                      {details.ahead > 0 && details.behind > 0 ? " " : ""}
                      {details.behind > 0 ? `↓${details.behind}` : ""}
                    </span>
                  )}
                  <ChevronDown
                    className="size-3.5 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                </button>
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Content
                  side="bottom"
                  align="end"
                  sideOffset={6}
                  className="dropdown-glass z-50 w-64 overflow-hidden rounded-xl text-popover-foreground data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95"
                >
                  <div className="flex h-9 items-center gap-2 border-b border-border px-3">
                    <Search
                      className="size-3.5 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <input
                      autoFocus
                      type="text"
                      aria-label="Search or create branch"
                      placeholder="Switch or create branch…"
                      value={branchQuery}
                      onChange={(event) => setBranchQuery(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key !== "Enter") return;
                        event.preventDefault();
                        if (filteredBranches[0] && filteredBranches[0] !== details.branch)
                          handleSwitchBranch(filteredBranches[0], false);
                        else if (canCreateBranch) handleSwitchBranch(trimmedBranchQuery, true);
                      }}
                      className="min-w-0 flex-1 border-0 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground/70"
                    />
                  </div>
                  <div className="flex max-h-60 flex-col gap-0.5 overflow-y-auto p-1.5">
                    {filteredBranches.map((branch) => {
                      const current = !details.detached && branch === details.branch;
                      return (
                        <button
                          key={branch}
                          type="button"
                          disabled={Boolean(busy)}
                          onClick={() => {
                            if (current) setBranchOpen(false);
                            else handleSwitchBranch(branch, false);
                          }}
                          className={cn(
                            "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors hover:bg-accent",
                            current
                              ? "bg-foreground/[0.08] font-medium text-foreground"
                              : "text-foreground/90",
                          )}
                        >
                          <GitBranch
                            className="size-3.5 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
                          <span className="min-w-0 flex-1 truncate">{branch}</span>
                          {current && (
                            <Check
                              className="size-3.5 shrink-0 text-foreground"
                              aria-hidden="true"
                            />
                          )}
                        </button>
                      );
                    })}
                    {canCreateBranch && (
                      <button
                        type="button"
                        disabled={Boolean(busy)}
                        onClick={() => handleSwitchBranch(trimmedBranchQuery, true)}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-foreground transition-colors hover:bg-accent"
                      >
                        <Plus
                          className="size-3.5 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                        <span className="min-w-0 flex-1 truncate">
                          Create branch “{trimmedBranchQuery}”
                        </span>
                      </button>
                    )}
                    {!filteredBranches.length && !canCreateBranch && (
                      <p className="m-0 px-2.5 py-3 text-center text-xs text-muted-foreground">
                        No matching branches.
                      </p>
                    )}
                  </div>
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>

            {/* Commit, push & PR menu */}
            <Popover.Root open={gitMenuOpen} onOpenChange={setGitMenuOpen}>
              <Popover.Trigger asChild>
                <button
                  type="button"
                  aria-label="Commit, push and PR"
                  className={rowButton}
                  disabled={pending || Boolean(busy)}
                >
                  <GitCommitHorizontal
                    className="size-4 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 truncate">Commit, push &amp; PR</span>
                  {busy === "commit" || busy === "push" || busy === "pr" ? (
                    <Loader2
                      className="size-3.5 shrink-0 animate-spin text-muted-foreground"
                      aria-hidden="true"
                    />
                  ) : (
                    <ChevronDown
                      className="size-3.5 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                  )}
                </button>
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Content
                  side="bottom"
                  align="end"
                  sideOffset={6}
                  className="dropdown-glass z-50 w-56 overflow-hidden rounded-xl p-1.5 text-popover-foreground data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95"
                >
                  <button
                    type="button"
                    disabled={!details.dirty || Boolean(busy)}
                    onClick={() => {
                      setGitMenuOpen(false);
                      setError("");
                      setGitForm("commit");
                    }}
                    className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-foreground/90 transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-45"
                  >
                    <GitCommitHorizontal
                      className="size-4 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 truncate">Commit changes…</span>
                  </button>
                  <button
                    type="button"
                    disabled={!details.hasRemote || details.detached || Boolean(busy)}
                    onClick={() => {
                      setGitMenuOpen(false);
                      handlePush();
                    }}
                    className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-foreground/90 transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-45"
                  >
                    <Upload className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">
                      {details.hasUpstream ? "Push branch" : "Publish branch"}
                    </span>
                    {details.ahead > 0 && (
                      <span className="font-mono text-[11px] text-muted-foreground">
                        ↑{details.ahead}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    disabled={!details.hasRemote || details.detached || Boolean(busy)}
                    onClick={() => {
                      setGitMenuOpen(false);
                      setError("");
                      setGitForm("pr");
                    }}
                    className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-foreground/90 transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-45"
                  >
                    <GitPullRequest
                      className="size-4 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 truncate">Create pull request…</span>
                  </button>
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>

            {gitForm === "commit" && (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleCommit(false);
                }}
                className="my-1 flex flex-col gap-1.5 rounded-xl border border-border bg-background/60 p-2"
              >
                <Input
                  autoFocus
                  aria-label="Commit message"
                  placeholder="Commit message…"
                  className="h-7 text-xs"
                  value={commitMessage}
                  onChange={(event) => setCommitMessage(event.target.value)}
                />
                <div className="flex items-center justify-end gap-1.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-xs"
                    disabled={busy === "commit"}
                    onClick={() => {
                      setGitForm(undefined);
                      setCommitMessage("");
                    }}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="submit"
                    variant="outline"
                    size="sm"
                    className="h-6 px-2 text-xs"
                    disabled={busy === "commit" || !commitMessage.trim()}
                  >
                    Commit
                  </Button>
                  {details.hasRemote && !details.detached && (
                    <Button
                      type="button"
                      size="sm"
                      className="primary h-6 px-2 text-xs"
                      disabled={busy === "commit" || !commitMessage.trim()}
                      onClick={() => void handleCommit(true)}
                    >
                      Commit &amp; push
                    </Button>
                  )}
                </div>
              </form>
            )}

            {gitForm === "pr" && (
              <form
                onSubmit={(event) => void handleCreatePr(event)}
                className="my-1 flex flex-col gap-1.5 rounded-xl border border-border bg-background/60 p-2"
              >
                <Input
                  autoFocus
                  aria-label="Pull request title"
                  placeholder="PR title (optional, uses commit)"
                  className="h-7 text-xs"
                  value={prTitle}
                  onChange={(event) => setPrTitle(event.target.value)}
                />
                <label className="flex items-center gap-1.5 px-0.5 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={prDraft}
                    onChange={(event) => setPrDraft(event.target.checked)}
                  />
                  Draft pull request
                </label>
                <div className="flex items-center justify-end gap-1.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-xs"
                    disabled={busy === "pr"}
                    onClick={() => {
                      setGitForm(undefined);
                      setPrTitle("");
                    }}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="submit"
                    size="sm"
                    className="primary h-6 px-2.5 text-xs"
                    disabled={busy === "pr"}
                  >
                    {busy === "pr" ? "Creating…" : "Create PR"}
                  </Button>
                </div>
              </form>
            )}

            {/* Changes row -> opens Review */}
            <button type="button" className={rowButton} onClick={onOpenReview}>
              <FileDiff className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">
                Changes
                {workspace.baseCommit && (
                  <span className="ml-1 text-xs text-muted-foreground/70">vs base</span>
                )}
              </span>
              {hasChanges ? (
                <span className="flex shrink-0 items-center gap-1.5 font-mono text-xs tabular-nums">
                  <span className="text-positive">+{details.insertions}</span>
                  <span className="text-destructive">-{details.deletions}</span>
                </span>
              ) : (
                <span className="shrink-0 text-xs text-muted-foreground/60">Clean</span>
              )}
            </button>
          </div>
        )}

        {/* Inline feedback for Git / editor / script actions */}
        {error && (
          <div
            role="alert"
            className="mt-2 flex items-start gap-1.5 rounded-lg bg-destructive/10 px-2.5 py-2 text-xs text-destructive"
          >
            <span className="min-w-0 flex-1 break-words">{error}</span>
            <button
              type="button"
              aria-label="Dismiss panel error"
              className="shrink-0 opacity-75 hover:opacity-100"
              onClick={() => setError("")}
            >
              <X className="size-3.5" />
            </button>
          </div>
        )}

        {notice && (
          <div
            role="status"
            className="mt-2 flex items-center gap-1.5 rounded-lg bg-foreground/[0.06] px-2.5 py-2 text-xs text-foreground/90"
          >
            {notice.url ? (
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-1 text-left underline decoration-foreground/30 underline-offset-2 hover:text-foreground"
                onClick={() => void window.kairo.openExternal(notice.url!)}
              >
                <span className="truncate">{notice.text}</span>
                <ExternalLink className="size-3 shrink-0" aria-hidden="true" />
              </button>
            ) : (
              <span className="min-w-0 flex-1 truncate">{notice.text}</span>
            )}
            <button
              type="button"
              aria-label="Dismiss notice"
              className="shrink-0 text-muted-foreground hover:text-foreground"
              onClick={() => setNotice(undefined)}
            >
              <X className="size-3.5" />
            </button>
          </div>
        )}

        {/* Lineage section */}
        <div className="mt-2.5 flex flex-col gap-0.5 border-t border-border pt-2.5">
          <div className="px-2 pb-0.5 text-[11.5px] font-medium text-muted-foreground/75">
            Lineage
          </div>
          {lineage.length > 0 ? (
            <>
              <button
                type="button"
                className={rowButton}
                aria-expanded={lineageOpen}
                onClick={() => setLineageOpen((open) => !open)}
              >
                <Bot className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">Previous agents</span>
                {failedLineage > 0 && (
                  <span className="shrink-0 text-xs font-medium text-destructive">
                    {failedLineage} failed
                  </span>
                )}
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                  {lineage.length}
                </span>
                {lineageOpen ? (
                  <ChevronDown
                    className="size-3.5 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                ) : (
                  <ChevronRight
                    className="size-3.5 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                )}
              </button>
              {lineageOpen && (
                <div className="mt-0.5 flex flex-col gap-0.5 pl-1">
                  {lineage.map((item) => {
                    const clickable = Boolean(item.chatId || item.sessionId);
                    const dotClass =
                      item.status === "failed"
                        ? "bg-destructive"
                        : item.status === "running"
                          ? "bg-primary"
                          : item.status === "waiting"
                            ? "bg-warning"
                            : item.status === "completed"
                              ? "bg-positive"
                              : "bg-muted-foreground/45";
                    return (
                      <button
                        key={item.id}
                        type="button"
                        disabled={!clickable}
                        onClick={() => {
                          if (item.chatId) onOpenChat(item.chatId);
                          else if (item.sessionId) onOpenSession(item.sessionId);
                        }}
                        className={cn(
                          "flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left text-xs transition-colors",
                          clickable
                            ? "text-foreground/85 hover:bg-[var(--sidebar-row-hover)] hover:text-foreground"
                            : "cursor-default text-muted-foreground",
                        )}
                      >
                        <span
                          className={cn("size-1.5 shrink-0 rounded-full", dotClass)}
                          aria-hidden="true"
                        />
                        <span className="min-w-0 flex-1 truncate">{item.title}</span>
                        <span className="shrink-0 text-[11px] text-muted-foreground/75">
                          {item.status === "failed"
                            ? "failed"
                            : item.role
                              ? item.role
                              : item.kind === "task"
                                ? item.status
                                : item.kind}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </>
          ) : (
            <div className="flex items-center gap-2.5 px-2 py-1.5 text-[13px] text-muted-foreground/65">
              <Bot className="size-4 shrink-0" aria-hidden="true" />
              <span className="truncate">No previous agents</span>
            </div>
          )}
        </div>
      </div>
    </aside>
  );
}

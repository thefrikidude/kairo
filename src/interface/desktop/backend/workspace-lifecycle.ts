import { randomUUID } from "node:crypto";
import type {
  TaskWorkspace,
  WorkspaceCreation,
  WorkspaceOperation,
  ProjectPreferences,
} from "../../../domain/task-workspace.js";
import { GitWorkspaces } from "../../../infrastructure/repository/git-workspaces.js";
import { SqliteTerminalSessionStore } from "../../../infrastructure/persistence/sqlite-terminal-session-store.js";
import {
  copyWorkspacePaths,
  literalPath,
  runWorkspaceSetup,
} from "../../../infrastructure/workspaces/workspace-preparation.js";
const active = (op: WorkspaceOperation) => ["checkout", "copy", "setup"].includes(op.phase);

/** Background preparation is durable; terminal navigation never awaits its completion. */
export class WorkspaceLifecycle {
  private runs = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  private closed = false;
  constructor(
    private store: SqliteTerminalSessionStore,
    private git: GitWorkspaces,
    private changed: () => void,
    private launch: (workspaceId: string, agentId: string) => Promise<void>,
  ) {}
  async reconcile(): Promise<void> {
    for (const operation of this.store.operations().filter(active)) {
      await this.adopt(operation).catch(() => {});
      operation.phase = "interrupted";
      operation.error =
        "Preparation was interrupted. Retry or open a shell; setup was not restarted.";
      this.save(operation);
    }
  }
  private save(operation: WorkspaceOperation): void {
    this.store.saveOperation(operation);
    this.changed();
  }
  private async adopt(operation: WorkspaceOperation): Promise<TaskWorkspace | undefined> {
    const tree = (await this.git.list(operation.repositoryPath)).find(
      (tree) => tree.directory === operation.directory && !tree.prunable,
    );
    if (!tree || tree.branch !== operation.branch) return undefined;
    // Adopting runs again after a restart or a retry; the worktree's chat is made only once.
    const description = await this.git.describe(operation.directory);
    const known =
      (operation.workspaceId ? this.store.workspace(operation.workspaceId) : undefined) ??
      this.store.managedChat(description.directory);
    if (known?.removedAt) throw new Error("This chat was removed. Choose another folder.");
    if (known) {
      operation.workspaceId = known.id;
      return known;
    }
    const chat = this.store.addChat({
      ...description,
      projectPath: operation.repositoryPath,
      managed: true,
      baseCommit: operation.baseCommit,
      name: operation.name,
      parentChatId: operation.parentChatId,
    });
    operation.workspaceId = chat.id;
    return chat;
  }
  busy(workspaceId: string): boolean {
    return this.store
      .operations()
      .some((op) => op.workspaceId === workspaceId && this.runs.has(op.id));
  }
  async preferences(project: string, input?: unknown): Promise<ProjectPreferences> {
    const repositoryPath = (await this.git.describe(project)).repositoryPath;
    if (input == null) return this.store.preferences(repositoryPath);
    const value = input as Partial<ProjectPreferences>;
    if (
      !value ||
      typeof value.setupScript !== "string" ||
      value.setupScript.length > 16_000 ||
      !Array.isArray(value.copyPaths) ||
      value.copyPaths.length > 100 ||
      (value.baseRef !== undefined &&
        (typeof value.baseRef !== "string" || value.baseRef.trim().startsWith("-"))) ||
      (value.scripts !== undefined && (!Array.isArray(value.scripts) || value.scripts.length > 50))
    )
      throw new Error("Invalid project preferences.");
    const existing = this.store.preferences(repositoryPath);
    const rawScripts = value.scripts === undefined ? existing.scripts : value.scripts;
    const scripts = rawScripts?.map((entry) => {
      if (
        !entry ||
        typeof entry.id !== "string" ||
        !entry.id.trim() ||
        typeof entry.name !== "string" ||
        !entry.name.trim() ||
        entry.name.trim().length > 80 ||
        typeof entry.command !== "string" ||
        !entry.command.trim() ||
        entry.command.trim().length > 4_000
      )
        throw new Error("Each project script needs a name and command.");
      return { id: entry.id.trim(), name: entry.name.trim(), command: entry.command.trim() };
    });
    const preferences: ProjectPreferences = {
      repositoryPath,
      baseRef: value.baseRef?.trim() || undefined,
      setupScript: value.setupScript,
      copyPaths: [...new Set(value.copyPaths.map(literalPath))],
      ...(scripts?.length ? { scripts } : {}),
    };
    this.store.savePreferences(preferences);
    return preferences;
  }
  async create(input: WorkspaceCreation): Promise<void> {
    if (this.closed) throw new Error("Kairo is shutting down.");
    if (
      !input ||
      typeof input.project !== "string" ||
      typeof input.name !== "string" ||
      !input.name.trim() ||
      input.name.length > 200 ||
      !input.selection
    )
      throw new Error("Enter a chat name and project.");
    const project = await this.git.describe(input.project);
    if (input.selection.kind !== "worktree") {
      // The project folder (or an existing worktree) is shared: each new chat there is its own.
      const description =
        input.selection.kind === "folder"
          ? project
          : input.selection.kind === "existing"
            ? await this.git.existing(input.project, input.selection.directory)
            : undefined;
      if (!description) throw new Error("Choose where the chat runs.");
      const chat = this.store.addChat({
        ...description,
        projectPath: project.repositoryPath,
        name: input.name.trim(),
      });
      this.store.setActiveSession(undefined);
      this.store.setActiveWorkspace(chat.id);
      if (input.agentId) await this.launch(chat.id, input.agentId);
      return;
    }
    await this.prepare({
      project: project.repositoryPath,
      name: input.name,
      branch: input.selection.branch || undefined,
      baseRef: input.selection.baseRef,
      agentId: input.agentId,
    });
  }
  /**
   * Creates a worktree for a task an orchestrator chat started and waits until it is ready to
   * use (checked out, files copied, setup script run). A failure is thrown with its reason.
   */
  async createForTask(input: {
    project: string;
    name: string;
    baseRef?: string;
    parentChatId: string;
  }): Promise<TaskWorkspace> {
    if (this.closed) throw new Error("Kairo is shutting down.");
    const operation = await this.prepare({
      ...input,
      project: (await this.git.describe(input.project)).repositoryPath,
    });
    await this.runs.get(operation.id)?.promise;
    const workspace = operation.workspaceId
      ? this.store.workspace(operation.workspaceId)
      : undefined;
    if (operation.phase !== "ready" || !workspace)
      throw new Error(operation.error ?? "The worktree could not be prepared.");
    return workspace;
  }
  /** Plans a worktree and starts preparing it in the background. */
  private async prepare(input: {
    project: string;
    name: string;
    branch?: string;
    baseRef?: string;
    agentId?: string;
    parentChatId?: string;
  }): Promise<WorkspaceOperation> {
    const preferences = this.store.preferences(input.project);
    const baseRef =
      input.baseRef || (await this.git.refs(input.project, preferences.baseRef)).defaultRef;
    const plan = await this.git.plan(input.project, input.name, input.branch, baseRef);
    const operation: WorkspaceOperation = {
      id: randomUUID(),
      repositoryPath: plan.repositoryPath,
      directory: plan.directory,
      branch: plan.branch,
      baseCommit: plan.baseCommit,
      name: input.name.trim(),
      agentId: input.agentId,
      parentChatId: input.parentChatId,
      preferences,
      copiedPaths: [],
      phase: "checkout",
      output: "",
      createdAt: Date.now(),
    };
    this.save(operation);
    this.run(operation);
    return operation;
  }
  cancel(id: string): void {
    const run = this.runs.get(id);
    if (!run) throw new Error("Preparation is no longer running.");
    run.controller.abort();
  }
  async retry(id: string): Promise<void> {
    if (this.closed || this.runs.has(id))
      throw new Error("Preparation is already running or shutting down.");
    const op = this.store.operations().find((op) => op.id === id);
    if (!op || active(op) || op.phase === "ready")
      throw new Error("Choose a failed or interrupted preparation.");
    if (
      op.workspaceId &&
      (this.store.workspace(op.workspaceId)?.archivedAt ||
        this.store.workspace(op.workspaceId)?.removedAt)
    )
      throw new Error("Restore this chat before retrying.");
    op.preferences = this.store.preferences(op.repositoryPath);
    op.error = undefined;
    op.phase = op.workspaceId ? "copy" : "checkout";
    this.save(op);
    this.run(op);
  }
  private run(op: WorkspaceOperation): void {
    const controller = new AbortController();
    // Defer work until its cancellation handle has been registered.
    const promise = Promise.resolve().then(async () => {
      let logTimer: ReturnType<typeof setTimeout> | undefined;
      const output = (text: string) => {
        op.output = (op.output + text).slice(-32_000);
        logTimer ??= setTimeout(() => {
          logTimer = undefined;
          this.save(op);
        }, 100);
      };
      try {
        if (!op.workspaceId) {
          let workspace = await this.adopt(op);
          if (!workspace) {
            await this.git.checkout(
              {
                repositoryPath: op.repositoryPath,
                directory: op.directory,
                kind: "worktree",
                managed: true,
                branch: op.branch,
                baseCommit: op.baseCommit,
              },
              controller.signal,
            );
            workspace = await this.adopt(op);
          }
          if (!workspace)
            throw new Error(
              "Checkout was created but could not be registered. Retry to recover it.",
            );
          this.save(op);
        }
        controller.signal.throwIfAborted();
        const workspace = this.store.workspace(op.workspaceId!)!;
        this.store.updateWorkspace(workspace.id, { unavailable: false });
        op.phase = "copy";
        this.save(op);
        await copyWorkspacePaths(
          op.repositoryPath,
          workspace.directory,
          op.preferences.copyPaths,
          op.copiedPaths,
          controller.signal,
          (path) => {
            op.copiedPaths.push(path);
            this.save(op);
          },
        );
        op.phase = "setup";
        this.save(op);
        await runWorkspaceSetup(
          op.preferences.setupScript,
          op.repositoryPath,
          workspace.directory,
          controller.signal,
          output,
        );
        controller.signal.throwIfAborted();
        op.phase = "ready";
        this.save(op);
        if (op.agentId && !this.closed) {
          try {
            await this.launch(workspace.id, op.agentId);
          } catch (error) {
            op.error = `Worktree ready; agent launch failed: ${error instanceof Error ? error.message : String(error)}`;
          }
        }
      } catch (error) {
        // Git may finish just before cancellation; retain and catalog any surviving checkout.
        await this.adopt(op).catch(() => {});
        op.phase = controller.signal.aborted ? "cancelled" : "failed";
        op.error = controller.signal.aborted
          ? "Preparation cancelled. Created files are retained."
          : error instanceof Error
            ? error.message
            : String(error);
        this.save(op);
      } finally {
        if (logTimer) clearTimeout(logTimer);
        this.save(op);
        this.runs.delete(op.id);
      }
    });
    this.runs.set(op.id, { controller, promise });
  }
  async close(): Promise<void> {
    this.closed = true;
    for (const run of this.runs.values()) run.controller.abort();
    await Promise.allSettled([...this.runs.values()].map((run) => run.promise));
  }
}

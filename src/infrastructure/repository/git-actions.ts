import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";
import type { GitCommitResult, GitPrResult, GitPushResult } from "../../domain/task-workspace.js";
import { gitOutput, workspaceDiffStats } from "../tools/workspace-review.js";

const execute = promisify(execFile);
const git = process.platform === "darwin" ? "/usr/bin/git" : "git";

export type GitSummary = {
  git: boolean;
  branch?: string;
  detached?: boolean;
  branches: string[];
  defaultBranch?: string;
  ahead: number;
  behind: number;
  hasUpstream: boolean;
  hasRemote: boolean;
  dirty: boolean;
  filesChanged: number;
  insertions: number;
  deletions: number;
  untrackedFiles: number;
};

async function runCommand(
  executable: string,
  directory: string,
  args: string[],
  timeout = 30_000,
): Promise<{ stdout: string; stderr: string }> {
  try {
    return await execute(executable, args, {
      cwd: directory,
      encoding: "utf8",
      timeout,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
  } catch (error) {
    const detail = error as NodeJS.ErrnoException & { stderr?: string; stdout?: string };
    if (detail.code === "ENOENT" && executable === "gh")
      throw new Error("Install the GitHub CLI (gh) to create pull requests from Kairo.");
    throw new Error(
      detail.stderr?.trim() || detail.stdout?.trim() || detail.message || "Git operation failed.",
    );
  }
}

async function gitWrite(directory: string, args: string[], timeout = 30_000): Promise<string> {
  return (await runCommand(git, directory, args, timeout)).stdout;
}

/**
 * Read-only Git status, branches, upstream counts, and diff stats for a folder. Never refreshes
 * or locks the index (`GIT_OPTIONAL_LOCKS=0`). Returns `git: false` outside a Git repository.
 */
export async function gitSummary(directory: string, baseCommit?: string): Promise<GitSummary> {
  let root: string;
  try {
    root = await realpath((await gitOutput(directory, ["rev-parse", "--show-toplevel"])).trim());
  } catch {
    return {
      git: false,
      branches: [],
      ahead: 0,
      behind: 0,
      hasUpstream: false,
      hasRemote: false,
      dirty: false,
      filesChanged: 0,
      insertions: 0,
      deletions: 0,
      untrackedFiles: 0,
    };
  }

  const [symbolic, headRev, branchLines, remoteLines, upstream, defaultSym, statusOut, stats] =
    await Promise.all([
      gitOutput(root, ["symbolic-ref", "--short", "HEAD"])
        .then((out) => out.trim())
        .catch(() => ""),
      gitOutput(root, ["rev-parse", "--short", "HEAD"])
        .then((out) => out.trim())
        .catch(() => ""),
      gitOutput(root, [
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(refname:short)",
        "refs/heads",
      ])
        .then((out) => out.trim().split("\n").filter(Boolean))
        .catch(() => [] as string[]),
      gitOutput(root, ["remote"])
        .then((out) => out.trim().split("\n").filter(Boolean))
        .catch(() => [] as string[]),
      gitOutput(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
        .then((out) => out.trim())
        .catch(() => ""),
      gitOutput(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
        .then((out) => out.trim().replace(/^origin\//, ""))
        .catch(() => ""),
      gitOutput(root, [
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--ignore-submodules=none",
        "--",
        ".",
      ]).catch(() => ""),
      workspaceDiffStats(directory, baseCommit),
    ]);

  const detached = !symbolic && Boolean(headRev);
  const branch = symbolic || (detached ? headRev : undefined);
  let ahead = 0;
  let behind = 0;
  if (upstream) {
    const counts = await gitOutput(root, ["rev-list", "--left-right", "--count", "@{u}...HEAD"])
      .then((out) => out.trim().split(/\s+/))
      .catch(() => []);
    behind = Number(counts[0]) || 0;
    ahead = Number(counts[1]) || 0;
  }

  const orderedBranches = symbolic
    ? [symbolic, ...branchLines.filter((item) => item !== symbolic)]
    : branchLines;

  return {
    git: true,
    ...(branch ? { branch } : {}),
    ...(detached ? { detached: true } : {}),
    branches: orderedBranches.slice(0, 200),
    ...(defaultSym ? { defaultBranch: defaultSym } : {}),
    ahead,
    behind,
    hasUpstream: Boolean(upstream),
    hasRemote: remoteLines.length > 0,
    dirty: statusOut.length > 0,
    filesChanged: stats?.filesChanged ?? 0,
    insertions: stats?.insertions ?? 0,
    deletions: stats?.deletions ?? 0,
    untrackedFiles: stats?.untrackedFiles ?? 0,
  };
}

/**
 * Serialized Git write operations (branch switching, committing, pushing, PR creation). Kept
 * separate from read-only review code so review never locks or mutates the index.
 */
export class GitActions {
  private mutations = new Map<string, Promise<unknown>>();

  private async repoRoot(directory: string): Promise<string> {
    const actual = await realpath(directory);
    try {
      return await realpath((await gitWrite(actual, ["rev-parse", "--show-toplevel"])).trim());
    } catch (error) {
      if ((error as Error).message.includes("not a git repository"))
        throw new Error("This folder is not a Git repository.");
      throw error;
    }
  }

  private async serialize<T>(
    directory: string,
    operation: (root: string) => Promise<T>,
  ): Promise<T> {
    const root = await this.repoRoot(directory);
    const previous = this.mutations.get(root) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(() => operation(root));
    this.mutations.set(root, pending);
    try {
      return await pending;
    } finally {
      if (this.mutations.get(root) === pending) this.mutations.delete(root);
    }
  }

  async switchBranch(directory: string, rawBranch: string, create = false): Promise<string> {
    const branch = typeof rawBranch === "string" ? rawBranch.trim() : "";
    if (!branch || branch.startsWith("-")) throw new Error("Enter a valid branch name.");
    return this.serialize(directory, async (root) => {
      await gitWrite(root, ["check-ref-format", "--branch", branch]);
      if (create) {
        await gitWrite(root, ["checkout", "-b", branch]);
        return branch;
      }
      const localExists = await gitWrite(root, ["rev-parse", "--verify", `refs/heads/${branch}`])
        .then(() => true)
        .catch(() => false);
      if (localExists) {
        await gitWrite(root, ["checkout", branch]);
        return branch;
      }
      const remoteExists = await gitWrite(root, ["rev-parse", "--verify", `refs/remotes/${branch}`])
        .then(() => true)
        .catch(() => false);
      if (remoteExists) {
        await gitWrite(root, ["checkout", "--track", branch]);
        return (await gitWrite(root, ["symbolic-ref", "--short", "HEAD"])).trim();
      }
      throw new Error(`Branch “${branch}” does not exist.`);
    });
  }

  async commit(directory: string, rawMessage: string, stageAll = true): Promise<GitCommitResult> {
    const message = typeof rawMessage === "string" ? rawMessage.trim() : "";
    if (!message) throw new Error("Enter a commit message.");
    return this.serialize(directory, async (root) => {
      if (stageAll) await gitWrite(root, ["add", "-A"]);
      const clean = await gitWrite(root, ["diff", "--cached", "--quiet"])
        .then(() => true)
        .catch(() => false);
      if (clean) throw new Error("There are no changes to commit.");
      await gitWrite(root, ["commit", "-m", message]);
      const commit = (await gitWrite(root, ["rev-parse", "--short", "HEAD"])).trim();
      const branch = await gitWrite(root, ["symbolic-ref", "--short", "HEAD"])
        .then((out) => out.trim())
        .catch(() => undefined);
      const summary = message.split(/\r?\n/)[0] ?? message;
      return { commit, ...(branch ? { branch } : {}), summary };
    });
  }

  private async pushLocked(root: string): Promise<GitPushResult> {
    const branch = await gitWrite(root, ["symbolic-ref", "--short", "HEAD"])
      .then((out) => out.trim())
      .catch(() => "");
    if (!branch) throw new Error("Switch to a branch before pushing.");
    const upstream = await gitWrite(root, [
      "rev-parse",
      "--abbrev-ref",
      "--symbolic-full-name",
      "@{u}",
    ])
      .then((out) => out.trim())
      .catch(() => "");
    if (upstream) {
      const remote = upstream.split("/")[0] || "origin";
      const result = await runCommand(git, root, ["push"], 60_000);
      return { branch, remote, output: (result.stdout || result.stderr).trim() };
    }
    const remotes = (await gitWrite(root, ["remote"])).trim().split("\n").filter(Boolean);
    if (!remotes.length) throw new Error("No Git remote is configured for this repository.");
    const remote = remotes.includes("origin") ? "origin" : remotes[0]!;
    const result = await runCommand(git, root, ["push", "-u", remote, branch], 60_000);
    return { branch, remote, output: (result.stdout || result.stderr).trim() };
  }

  async push(directory: string): Promise<GitPushResult> {
    return this.serialize(directory, (root) => this.pushLocked(root));
  }

  async createPullRequest(
    directory: string,
    input?: { title?: string; body?: string; draft?: boolean },
  ): Promise<GitPrResult> {
    return this.serialize(directory, async (root) => {
      const pushed = await this.pushLocked(root);
      const args = ["pr", "create"];
      const title = input?.title?.trim();
      const body = input?.body?.trim();
      if (title) {
        args.push("--title", title, "--body", body ?? "");
      } else {
        args.push("--fill");
        if (body) args.push("--body", body);
      }
      if (input?.draft) args.push("--draft");
      const { stdout, stderr } = await runCommand("gh", root, args, 60_000);
      const match = `${stdout}\n${stderr}`.match(/https?:\/\/\S+/);
      if (!match)
        throw new Error(
          stdout.trim() || stderr.trim() || "Pull request created, but no URL was returned.",
        );
      return { url: match[0], branch: pushed.branch };
    });
  }
}

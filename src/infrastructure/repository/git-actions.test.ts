import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GitActions, gitSummary } from "./git-actions.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

async function createRepo(): Promise<{ root: string; repo: string; remote: string }> {
  const root = await mkdtemp(join(tmpdir(), "kairo-git-actions-"));
  const remote = join(root, "remote.git");
  const repo = join(root, "repo");
  await mkdir(remote);
  await mkdir(repo);
  git(remote, "init", "--bare", "-b", "main");
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "remote", "add", "origin", remote);
  await writeFile(join(repo, "README.md"), "hello\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-m", "initial commit");
  git(repo, "push", "-u", "origin", "main");
  return { root, repo, remote };
}

test("gitSummary reports non-Git folders cleanly and GitActions refuses writes outside Git", async () => {
  const plain = await mkdtemp(join(tmpdir(), "kairo-git-plain-"));
  const actions = new GitActions();
  try {
    const summary = await gitSummary(plain);
    assert.equal(summary.git, false);
    assert.deepEqual(summary.branches, []);
    await assert.rejects(() => actions.switchBranch(plain, "main"), /not a Git repository/);
    await assert.rejects(() => actions.commit(plain, "msg"), /not a Git repository/);
    await assert.rejects(() => actions.push(plain), /not a Git repository/);
  } finally {
    await rm(plain, { recursive: true, force: true });
  }
});

test("switchBranch creates and switches branches and rejects invalid or missing names", async () => {
  const { root, repo } = await createRepo();
  const actions = new GitActions();
  try {
    assert.equal(await actions.switchBranch(repo, "feat/details", true), "feat/details");
    assert.equal(git(repo, "symbolic-ref", "--short", "HEAD"), "feat/details");

    assert.equal(await actions.switchBranch(repo, "main"), "main");
    assert.equal(git(repo, "symbolic-ref", "--short", "HEAD"), "main");

    const summary = await gitSummary(repo);
    assert.equal(summary.git, true);
    assert.equal(summary.branch, "main");
    assert.equal(summary.branches[0], "main");
    assert.ok(summary.branches.includes("feat/details"));

    await assert.rejects(() => actions.switchBranch(repo, "-bad"), /valid branch name/);
    await assert.rejects(() => actions.switchBranch(repo, "does-not-exist"), /does not exist/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("commit stages and records changes, reports stats beforehand, and refuses empty commits", async () => {
  const { root, repo } = await createRepo();
  const actions = new GitActions();
  try {
    await assert.rejects(() => actions.commit(repo, "   "), /Enter a commit message/);
    await assert.rejects(() => actions.commit(repo, "nothing here"), /no changes to commit/);

    await writeFile(join(repo, "README.md"), "hello\nworld\n");
    await writeFile(join(repo, "extra.txt"), "line 1\nline 2\n");

    const before = await gitSummary(repo);
    assert.equal(before.dirty, true);
    assert.equal(before.filesChanged, 2);
    assert.equal(before.insertions, 3);
    assert.equal(before.deletions, 0);

    const committed = await actions.commit(repo, 'feat: add "extra" file');
    assert.equal(committed.branch, "main");
    assert.equal(committed.summary, 'feat: add "extra" file');
    assert.ok(/^[0-9a-f]{7,}$/.test(committed.commit));

    const after = await gitSummary(repo);
    assert.equal(after.dirty, false);
    assert.equal(after.ahead, 1);
    assert.equal(after.behind, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("push sets upstream for new branches, pushes updates, and guards detached HEAD or missing remotes", async () => {
  const { root, repo, remote } = await createRepo();
  const actions = new GitActions();
  try {
    await actions.switchBranch(repo, "feat/push-test", true);
    await writeFile(join(repo, "note.txt"), "push me\n");
    await actions.commit(repo, "add note");

    const before = await gitSummary(repo);
    assert.equal(before.hasUpstream, false);
    assert.equal(before.hasRemote, true);

    const pushed = await actions.push(repo);
    assert.equal(pushed.branch, "feat/push-test");
    assert.equal(pushed.remote, "origin");
    assert.equal(git(remote, "rev-parse", "--verify", "refs/heads/feat/push-test").length, 40);

    const after = await gitSummary(repo);
    assert.equal(after.hasUpstream, true);
    assert.equal(after.ahead, 0);

    // Detached HEAD cannot push.
    git(repo, "checkout", "--detach", "HEAD");
    await assert.rejects(() => actions.push(repo), /Switch to a branch before pushing/);

    // Repo without remotes refuses push.
    git(repo, "checkout", "main");
    git(repo, "remote", "remove", "origin");
    await assert.rejects(() => actions.push(repo), /No Git remote is configured/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

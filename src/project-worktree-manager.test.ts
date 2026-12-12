import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ProjectWorktreeError,
  ProjectWorktreeManager,
} from "./project-worktree-manager.js";

const root = mkdtempSync(join(tmpdir(), "devspace-worktree-manager-"));
const projectRoot = join(root, "project");
const managedRoot = join(root, "managed");
mkdirSync(projectRoot, { recursive: true });
const calls: Array<{ cwd: string; args: string[] }> = [];
let dirty = false;
const manager = new ProjectWorktreeManager({
  rootDir: managedRoot,
  createWorktreeId: () => "worktree-a",
  runGit: async (cwd, args) => {
    calls.push({ cwd, args });
    if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return `${realpathSync(cwd)}\n`;
    if (args[0] === "rev-parse" && args[1] === "--verify") return "base-sha\n";
    if (args[0] === "worktree" && args[1] === "add") {
      mkdirSync(String(args.at(-2)), { recursive: true });
      return "";
    }
    if (args[0] === "status") return dirty ? " M changed.txt\n" : "";
    if (args[0] === "symbolic-ref") return "refs/heads/devspace/thread-thread-a-worktree\n";
    if (args[0] === "rev-parse" && args[1] === "HEAD") return "head-sha\n";
    return "";
  },
});

try {
  const worktree = await manager.create({ threadId: "thread-a", projectRoot });
  assert.equal(worktree.baseSha, "base-sha");
  assert.ok(calls.some(({ args }) => args[0] === "worktree" && args[1] === "add"));
  assert.equal((await manager.status(worktree.worktreeRoot)).dirty, false);

  dirty = true;
  await assert.rejects(
    manager.remove({
      projectRoot,
      worktreeRoot: worktree.worktreeRoot,
      threadId: worktree.threadId,
      baseSha: worktree.baseSha,
    }),
    (error: unknown) =>
      error instanceof ProjectWorktreeError && error.code === "worktree_dirty",
  );

  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, {
    cwd, encoding: "utf8",
  }).trim();
  git(projectRoot, "init", "-q");
  git(projectRoot, "config", "user.name", "DevSpace Test");
  git(projectRoot, "config", "user.email", "test@example.invalid");
  git(projectRoot, "config", "commit.gpgsign", "false");
  writeFileSync(join(projectRoot, ".gitignore"), "*.local\n");
  git(projectRoot, "add", ".gitignore");
  git(projectRoot, "commit", "-qm", "fixture");
  const real = new ProjectWorktreeManager({ rootDir: managedRoot });
  const owned = await real.create({ projectRoot, threadId: "test-owned" });
  const checkout = owned.worktreeRoot;
  const ignored = join(checkout, "notes.local");
  writeFileSync(ignored, "keep these notes");
  await assert.rejects(real.remove(owned), { code: "worktree_dirty" });
  assert.ok(existsSync(ignored));
  renameSync(ignored, join(root, "saved.local"));

  git(checkout, "checkout", "-qb", "user-branch");
  await assert.rejects(real.remove(owned), { code: "worktree_branch_changed" });
  git(checkout, "checkout", "-q", "--detach");
  await assert.rejects(real.remove(owned), { code: "worktree_branch_changed" });
  git(checkout, "checkout", "-q", owned.branchRef.slice("refs/heads/".length));
  writeFileSync(join(checkout, "unmerged.txt"), "committed work\n");
  git(checkout, "add", "unmerged.txt");
  git(checkout, "commit", "-qm", "unmerged work");
  const tip = git(checkout, "rev-parse", "HEAD");
  assert.equal((await real.remove(owned)).removed, true);
  assert.equal(existsSync(checkout), false);
  assert.equal(git(projectRoot, "rev-parse", owned.branchRef), tip);
  assert.equal(git(projectRoot, "rev-parse", "user-branch"), owned.baseSha);
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log("project worktree manager tests passed");

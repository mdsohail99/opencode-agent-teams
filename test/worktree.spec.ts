import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { WorktreeManager } from "../src/worktree/manager.js"
import type { Harness } from "./harness.js"

const exec = promisify(execFile)

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, { cwd })
  return stdout.trim()
}

async function makeRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-teams-worktree-"))
  await git(dir, "init", "-q", "-b", "main")
  await git(dir, "config", "core.autocrlf", "false")
  await git(dir, "config", "user.email", "test@test.local")
  await git(dir, "config", "user.name", "Test")
  await fs.writeFile(path.join(dir, "README.md"), "hello\n")
  await git(dir, "add", "-A")
  await git(dir, "commit", "-qm", "init")
  return dir
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

export function registerWorktreeTests(t: Harness): void {
  t.test("worktree", "uncommitted teammate work merges back into the main project", async () => {
    const repo = await makeRepo()
    try {
      const sandbox = await WorktreeManager.createSandbox(repo, "Backend", "task0001")
      await fs.writeFile(path.join(sandbox.worktreePath, "feature.txt"), "uncommitted work\n")
      const result = await WorktreeManager.reconcileAndCleanup(repo, sandbox, "feat: feature")
      assert.equal(result.success, true, `reconcile should succeed: ${result.error ?? ""}`)
      assert.equal(result.merged, true, "reconcile should report a merge")
      assert.equal(await fs.readFile(path.join(repo, "feature.txt"), "utf-8"), "uncommitted work\n")
    } finally {
      await fs.rm(repo, { recursive: true, force: true })
    }
  })

  t.test("worktree", "pre-committed teammate work merges back (proved work-loss bug)", async () => {
    const repo = await makeRepo()
    try {
      const sandbox = await WorktreeManager.createSandbox(repo, "Backend", "task0002")
      await fs.writeFile(path.join(sandbox.worktreePath, "committed.txt"), "already saved work\n")
      await git(sandbox.worktreePath, "add", "-A")
      await git(sandbox.worktreePath, "commit", "-qm", "teammate saves its own work")
      // Worktree is now clean, but its branch is ahead of main. That work
      // must still be merged back, never discarded.
      const result = await WorktreeManager.reconcileAndCleanup(repo, sandbox, "feat: committed")
      assert.equal(result.success, true, `reconcile should succeed: ${result.error ?? ""}`)
      assert.equal(result.merged, true, "pre-committed work must be merged, not discarded")
      assert.equal(
        await fs.readFile(path.join(repo, "committed.txt"), "utf-8"),
        "already saved work\n",
        "pre-committed file must arrive in the main project",
      )
    } finally {
      await fs.rm(repo, { recursive: true, force: true })
    }
  })

  t.test("worktree", "dirty main project preserves the teammate branch and reports an error", async () => {
    const repo = await makeRepo()
    try {
      const sandbox = await WorktreeManager.createSandbox(repo, "Backend", "task0003")
      await fs.writeFile(path.join(sandbox.worktreePath, "feature.txt"), "teammate work\n")
      // User has unsaved changes in the main project.
      await fs.writeFile(path.join(repo, "README.md"), "user is mid-edit\n")
      const result = await WorktreeManager.reconcileAndCleanup(repo, sandbox, "feat: feature")
      assert.equal(result.success, false, "reconcile must not merge into a dirty main project")
      assert.equal(result.merged, false)
      assert.ok(result.error, "reconcile must explain the problem")
      const branches = await git(repo, "branch", "--list", sandbox.branchName)
      assert.ok(
        branches.includes(sandbox.branchName),
        `teammate branch ${sandbox.branchName} must be preserved for inspection`,
      )
      assert.equal(
        await fs.readFile(path.join(repo, "README.md"), "utf-8"),
        "user is mid-edit\n",
        "the user's unsaved changes must be untouched",
      )
    } finally {
      await fs.rm(repo, { recursive: true, force: true })
    }
  })

  t.test("worktree", "secret .env file is not auto-committed or merged", async () => {
    const repo = await makeRepo()
    try {
      const sandbox = await WorktreeManager.createSandbox(repo, "Backend", "task0004")
      await fs.writeFile(path.join(sandbox.worktreePath, "feature.txt"), "real work\n")
      await fs.writeFile(path.join(sandbox.worktreePath, ".env"), "SECRET=hunter2\n")
      const result = await WorktreeManager.reconcileAndCleanup(repo, sandbox, "feat: feature")
      assert.equal(result.success, true, `reconcile should succeed: ${result.error ?? ""}`)
      assert.equal(await exists(path.join(repo, "feature.txt")), true, "real work should merge back")
      assert.equal(await exists(path.join(repo, ".env")), false, ".env must not land in the main project")
      const tracked = await git(repo, "ls-files")
      assert.ok(!tracked.split("\n").includes(".env"), ".env must never be committed")
      const log = await git(repo, "log", "--all", "--name-only", "--pretty=format:")
      assert.ok(!log.split("\n").includes(".env"), ".env must not appear in any commit")
    } finally {
      await fs.rm(repo, { recursive: true, force: true })
    }
  })

  t.test("worktree", "base repo git status is clean while a sandbox exists", async () => {
    const repo = await makeRepo()
    try {
      const sandbox = await WorktreeManager.createSandbox(repo, "Backend", "task0010")
      assert.equal(await exists(sandbox.worktreePath), true, "sandbox folder should exist")
      const status = await git(repo, "status", "--porcelain")
      assert.equal(
        status,
        "",
        `teammate folders must be ignored in the user's repo, git status showed:\n${status}`,
      )
      await WorktreeManager.discardSandbox(repo, sandbox)
    } finally {
      await fs.rm(repo, { recursive: true, force: true })
    }
  })

  t.test("worktree", "teammate-committed .env is refused, branch preserved, nothing merged", async () => {
    const repo = await makeRepo()
    try {
      const sandbox = await WorktreeManager.createSandbox(repo, "Backend", "task0011")
      await fs.writeFile(path.join(sandbox.worktreePath, "feature.txt"), "real work\n")
      await fs.writeFile(path.join(sandbox.worktreePath, ".env"), "SECRET=<redacted>\n")
      // Teammate commits everything itself, including the secret file.
      await git(sandbox.worktreePath, "add", "-A")
      await git(sandbox.worktreePath, "commit", "-qm", "teammate commits all")
      const result = await WorktreeManager.reconcileAndCleanup(repo, sandbox, "feat: feature")
      assert.equal(result.success, false, "merge containing a committed .env must be refused")
      assert.equal(result.merged, false)
      assert.match(result.error ?? "", /\.env|secret/i, `error must name the secret problem: ${result.error}`)
      assert.equal(await exists(path.join(repo, ".env")), false, ".env must not land in the main project")
      assert.equal(await exists(path.join(repo, "feature.txt")), false, "nothing from that branch may merge")
      const branches = await git(repo, "branch", "--list", sandbox.branchName)
      assert.ok(branches.includes(sandbox.branchName), "teammate branch must be preserved")
      assert.equal(await exists(sandbox.worktreePath), true, "teammate folder must be preserved")
      const log = await git(repo, "log", "main", "--name-only", "--pretty=format:")
      assert.ok(!log.split("\n").includes(".env"), ".env must not enter main history")
    } finally {
      await fs.rm(repo, { recursive: true, force: true })
    }
  })

  t.test("worktree", ".env.example is allowed and merges back", async () => {
    const repo = await makeRepo()
    try {
      const sandbox = await WorktreeManager.createSandbox(repo, "Backend", "task0012")
      await fs.writeFile(path.join(sandbox.worktreePath, ".env.example"), "SECRET=\n")
      await fs.writeFile(path.join(sandbox.worktreePath, "feature.txt"), "real work\n")
      const result = await WorktreeManager.reconcileAndCleanup(repo, sandbox, "feat: feature")
      assert.equal(result.success, true, `reconcile should succeed: ${result.error ?? ""}`)
      assert.equal(result.merged, true)
      assert.equal(await exists(path.join(repo, ".env.example")), true, ".env.example should merge back")
      assert.equal(await exists(path.join(repo, "feature.txt")), true, "real work should merge back")
    } finally {
      await fs.rm(repo, { recursive: true, force: true })
    }
  })

  t.test("worktree", "merge conflict preserves branch and folder, main left clean", async () => {
    const repo = await makeRepo()
    try {
      const sandbox = await WorktreeManager.createSandbox(repo, "Backend", "task0013")
      await fs.writeFile(path.join(sandbox.worktreePath, "README.md"), "teammate version\n")
      await git(sandbox.worktreePath, "add", "-A")
      await git(sandbox.worktreePath, "commit", "-qm", "teammate edits readme")
      await fs.writeFile(path.join(repo, "README.md"), "main version\n")
      await git(repo, "add", "-A")
      await git(repo, "commit", "-qm", "main edits readme")
      const result = await WorktreeManager.reconcileAndCleanup(repo, sandbox, "feat: readme")
      assert.equal(result.success, false, "conflicting merge must not succeed")
      assert.equal(result.merged, false)
      assert.ok(result.error, "conflict must be explained")
      assert.equal(
        await fs.readFile(path.join(repo, "README.md"), "utf-8"),
        "main version\n",
        "main file must keep the main version after an aborted merge",
      )
      assert.equal(await git(repo, "status", "--porcelain"), "", "main folder must be left clean")
      const branches = await git(repo, "branch", "--list", sandbox.branchName)
      assert.ok(branches.includes(sandbox.branchName), "teammate branch must be preserved")
      assert.equal(await exists(sandbox.worktreePath), true, "teammate folder must be preserved")
    } finally {
      await fs.rm(repo, { recursive: true, force: true })
    }
  })

  t.test("worktree", "wrong base branch preserves work, retry on correct branch merges", async () => {
    const repo = await makeRepo()
    try {
      const sandbox = await WorktreeManager.createSandbox(repo, "Backend", "task0014")
      await fs.writeFile(path.join(sandbox.worktreePath, "feature.txt"), "teammate work\n")
      await git(sandbox.worktreePath, "add", "-A")
      await git(sandbox.worktreePath, "commit", "-qm", "teammate work")
      await git(repo, "checkout", "-qb", "someone-elses-branch")
      const blocked = await WorktreeManager.reconcileAndCleanup(repo, sandbox, "feat: feature")
      assert.equal(blocked.success, false, "must not merge into the wrong branch")
      assert.equal(blocked.merged, false)
      assert.equal(await exists(path.join(repo, "feature.txt")), false, "nothing merges into wrong branch")
      const branches = await git(repo, "branch", "--list", sandbox.branchName)
      assert.ok(branches.includes(sandbox.branchName), "teammate branch must be preserved")
      assert.equal(await exists(sandbox.worktreePath), true, "teammate folder must be preserved")
      await git(repo, "checkout", "-q", "main")
      const retry = await WorktreeManager.reconcileAndCleanup(repo, sandbox, "feat: feature")
      assert.equal(retry.success, true, `retry on correct branch should succeed: ${retry.error ?? ""}`)
      assert.equal(retry.merged, true)
      assert.equal(await fs.readFile(path.join(repo, "feature.txt"), "utf-8"), "teammate work\n")
    } finally {
      await fs.rm(repo, { recursive: true, force: true })
    }
  })

  t.test("worktree", "dirty stale worktree is preserved and sandbox creation refuses", async () => {
    const repo = await makeRepo()
    try {
      const sandbox = await WorktreeManager.createSandbox(repo, "Backend", "task0020")
      // Unsaved work left in the stale teammate folder.
      await fs.writeFile(path.join(sandbox.worktreePath, "unsaved.txt"), "do not lose me\n")
      // Reusing the same team/task targets the exact same folder and branch.
      await assert.rejects(
        WorktreeManager.createSandbox(repo, "Backend", "task0020"),
        /uncommitted|preserved|refusing/i,
        "creating a sandbox over a dirty stale worktree must refuse clearly",
      )
      assert.equal(
        await fs.readFile(path.join(sandbox.worktreePath, "unsaved.txt"), "utf-8"),
        "do not lose me\n",
        "the unsaved file in the stale worktree must be preserved",
      )
      const branches = await git(repo, "branch", "--list", sandbox.branchName)
      assert.ok(branches.includes(sandbox.branchName), "the stale teammate branch must be preserved")
    } finally {
      await fs.rm(repo, { recursive: true, force: true })
    }
  })

  t.test(
    "worktree",
    "discard preserves a branch not in the recorded base branch, even if in current HEAD",
    async () => {
      const repo = await makeRepo()
      try {
        const sandbox = await WorktreeManager.createSandbox(repo, "Backend", "task0021")
        assert.equal(sandbox.baseBranch, "main", "sandbox records main as its base branch")
        await fs.writeFile(path.join(sandbox.worktreePath, "feature.txt"), "teammate work\n")
        await git(sandbox.worktreePath, "add", "-A")
        await git(sandbox.worktreePath, "commit", "-qm", "teammate work")
        // The teammate commits land on a different branch, and that branch
        // is checked out, so they are contained in current HEAD but NOT in
        // the recorded base branch (main). Plain `git branch -d` would
        // delete the teammate branch here; discard must not.
        await git(repo, "checkout", "-qb", "someone-elses-branch")
        await git(repo, "merge", "--no-ff", "-m", "merge teammate into other branch", sandbox.branchName)
        const inMain = await git(repo, "branch", "--contains", sandbox.branchName)
        assert.ok(
          !inMain.split("\n").some((line) => line.replace(/^[* ]+/, "") === "main"),
          "setup check: teammate commits must not be in main",
        )
        await WorktreeManager.discardSandbox(repo, sandbox)
        const branches = await git(repo, "branch", "--list", sandbox.branchName)
        assert.ok(
          branches.includes(sandbox.branchName),
          `teammate branch ${sandbox.branchName} must be preserved: its commits are not in the recorded base branch (main), even though they are in current HEAD`,
        )
      } finally {
        await fs.rm(repo, { recursive: true, force: true })
      }
    },
  )

  t.test("worktree", "secret-only uncommitted changes are preserved, not discarded", async () => {
    const repo = await makeRepo()
    try {
      const sandbox = await WorktreeManager.createSandbox(repo, "Backend", "task0022")
      await fs.writeFile(path.join(sandbox.worktreePath, ".env"), "SECRET=keep-me\n")
      const result = await WorktreeManager.reconcileAndCleanup(repo, sandbox, "feat: secret only")
      assert.equal(result.success, false, "secret-only change must not report clean success")
      assert.equal(result.merged, false)
      assert.equal(result.preserved, true, "secret-only worktree must be preserved")
      assert.match(result.error ?? "", /\.env|secret/i, `error should name secret file: ${result.error}`)
      assert.equal(await exists(path.join(sandbox.worktreePath, ".env")), true, ".env must still exist in worktree")
      assert.equal(await exists(path.join(repo, ".env")), false, ".env must not land in main repo")
    } finally {
      await fs.rm(repo, { recursive: true, force: true })
    }
  })

  t.test("worktree", "detached HEAD refuses sandbox creation and merge", async () => {
    const repo = await makeRepo()
    try {
      const sandbox = await WorktreeManager.createSandbox(repo, "Backend", "task0023")
      await fs.writeFile(path.join(sandbox.worktreePath, "feature.txt"), "work\n")
      await git(sandbox.worktreePath, "add", "-A")
      await git(sandbox.worktreePath, "commit", "-qm", "work")
      const head = await git(repo, "rev-parse", "HEAD")
      await git(repo, "checkout", "-q", "--detach", head)
      await assert.rejects(
        WorktreeManager.createSandbox(repo, "Backend", "task0024"),
        /detached HEAD/i,
        "creating a sandbox from detached HEAD must refuse",
      )
      const blocked = await WorktreeManager.reconcileAndCleanup(
        repo,
        { ...sandbox, baseBranch: "HEAD" },
        "feat: detached",
      )
      assert.equal(blocked.success, false, "must not merge onto detached HEAD")
      assert.equal(blocked.merged, false)
      assert.equal(blocked.preserved, true)
      assert.match(blocked.error ?? "", /detached HEAD/i)
    } finally {
      await fs.rm(repo, { recursive: true, force: true })
    }
  })

  t.test("worktree", "discard preserves dirty worktree and its branch", async () => {
    const repo = await makeRepo()
    try {
      const sandbox = await WorktreeManager.createSandbox(repo, "Backend", "task0025")
      await fs.writeFile(path.join(sandbox.worktreePath, "unsaved.txt"), "wip\n")
      const result = await WorktreeManager.discardSandbox(repo, sandbox)
      assert.equal(result.preservedWorktree, true, "dirty worktree must be preserved")
      assert.equal(result.preservedBranch, true, "branch must be preserved with dirty worktree")
      assert.equal(result.removedWorktree, false)
      assert.equal(await exists(path.join(sandbox.worktreePath, "unsaved.txt")), true, "unsaved file must remain")
      const branches = await git(repo, "branch", "--list", sandbox.branchName)
      assert.ok(branches.includes(sandbox.branchName), "branch must still exist")
    } finally {
      await fs.rm(repo, { recursive: true, force: true })
    }
  })
}

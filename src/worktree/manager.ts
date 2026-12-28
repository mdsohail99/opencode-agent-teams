import { execFile } from "node:child_process"
import { promisify } from "node:util"
import path from "node:path"
import fs from "node:fs/promises"

const exec = promisify(execFile)

export interface WorktreeSandbox {
  worktreePath: string
  branchName: string
  baseBranch: string
  /** Commit the sandbox branch was created from, when known. */
  baseCommit?: string
}

export interface ReconcileResult {
  success: boolean
  merged: boolean
  commitHash?: string
  error?: string
  /** True when the teammate branch (and worktree) were kept for manual recovery. */
  preserved?: boolean
  branchName?: string
}

export interface DiscardResult {
  removedWorktree: boolean
  removedBranch: boolean
  preservedWorktree: boolean
  preservedBranch: boolean
  reason?: string
}

/**
 * Pathspecs that keep secret files out of the auto-commit.
 * `.env.example` is allowed back in afterwards because it holds no secrets.
 */
const SECRET_EXCLUSIONS = [
  ":(exclude).env",
  ":(exclude).env.*",
  ":(exclude)**/.env",
  ":(exclude)**/.env.*",
]

function isSecretPath(filePath: string): boolean {
  const base = path.posix.basename(filePath.replace(/\\/g, "/"))
  return base === ".env" || (base.startsWith(".env.") && base !== ".env.example")
}

/** Paths from `git status --porcelain` output, ignoring our own worktrees. */
function dirtyPaths(statusOutput: string): string[] {
  const paths: string[] = []
  for (const line of statusOutput.split("\n")) {
    if (line.length < 4) continue
    let filePath = line.slice(3).trim()
    // Renames are shown as "old -> new"; the new path is what matters here.
    const arrow = filePath.indexOf(" -> ")
    if (arrow >= 0) filePath = filePath.slice(arrow + 4)
    filePath = filePath.replace(/^"|"$/g, "")
    // Worktrees live inside the repo; they are not user changes.
    if (filePath === ".opencode/worktrees" || filePath.startsWith(".opencode/worktrees/")) {
      continue
    }
    paths.push(filePath)
  }
  return paths
}

export class WorktreeManager {
  static async getCurrentBranch(cwd: string): Promise<string> {
    try {
      const { stdout } = await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd })
      return stdout.trim() || "main"
    } catch {
      return "main"
    }
  }

  /**
   * Keep teammate worktrees out of the user's own change list
   * (git status) by adding them to the target repo's local exclude
   * file, never its tracked .gitignore. The exclude path is resolved
   * through git because linked worktrees and submodules have a .git
   * file, not a .git folder. Idempotent.
   */
  private static async ensureWorktreesIgnored(baseDir: string): Promise<void> {
    const { stdout } = await exec(
      "git",
      ["rev-parse", "--git-path", "info/exclude"],
      { cwd: baseDir },
    )
    const excludePath = path.resolve(baseDir, stdout.trim())
    let existing = ""
    try {
      existing = await fs.readFile(excludePath, "utf8")
    } catch {
      // No exclude file yet; it will be created below.
    }
    const alreadyIgnored = existing
      .split("\n")
      .some((line) => line.trim() === ".opencode/worktrees/" || line.trim() === ".opencode/worktrees")
    if (alreadyIgnored) return
    await fs.mkdir(path.dirname(excludePath), { recursive: true })
    const separator = existing.length === 0 || existing.endsWith("\n") ? "" : "\n"
    await fs.appendFile(
      excludePath,
      `${separator}# Agent Teams teammate worktrees\n.opencode/worktrees/\n`,
    )
  }

  /**
   * Secret paths committed anywhere on the teammate branch, across all
   * its commits, so a .env added in one commit and deleted in a later
   * one is still caught before it can enter the base branch history.
   * `.env.example` is allowed (isSecretPath excludes it).
   */
  private static async committedSecretPaths(
    baseDir: string,
    sandbox: WorktreeSandbox,
  ): Promise<string[]> {
    const base = sandbox.baseCommit || sandbox.baseBranch
    const { stdout } = await exec(
      "git",
      ["log", "--name-only", "--pretty=format:", `${base}..${sandbox.branchName}`],
      { cwd: baseDir },
    )
    const secrets = stdout
      .split("\n")
      .map((p) => p.trim())
      .filter((p) => p.length > 0 && isSecretPath(p))
    return [...new Set(secrets)]
  }

  /**
   * A stale worktree at the exact path we want to reuse is only removed
   * when it is proven to be a real, clean worktree. Anything else
   * (uncommitted changes, or a folder that is not a usable worktree)
   * is preserved and sandbox creation fails clearly, instead of
   * force-deleting possible work.
   */
  private static async removeStaleWorktreeIfClean(
    baseDir: string,
    worktreeDir: string,
  ): Promise<void> {
    try {
      await fs.access(worktreeDir)
    } catch {
      return // Nothing stale at this path.
    }

    let isListedWorktree = false
    try {
      const { stdout } = await exec("git", ["worktree", "list", "--porcelain"], {
        cwd: baseDir,
      })
      const target = path.resolve(worktreeDir)
      isListedWorktree = stdout
        .split("\n")
        .some((line) => line.startsWith("worktree ") && path.resolve(line.slice(9).trim()) === target)
    } catch {}
    if (!isListedWorktree) {
      throw new Error(
        `Refusing to reuse ${worktreeDir}: it already exists but is not a usable git worktree. ` +
          `It was preserved; move or remove it by hand, then retry.`,
      )
    }

    let status: string
    try {
      const result = await exec(
        "git",
        ["status", "--porcelain", "--untracked-files=all"],
        { cwd: worktreeDir },
      )
      status = result.stdout
    } catch {
      throw new Error(
        `Refusing to reuse stale worktree ${worktreeDir}: its state could not be checked. ` +
          `It was preserved; inspect it by hand, then retry.`,
      )
    }
    if (status.trim().length > 0) {
      throw new Error(
        `Refusing to remove stale worktree ${worktreeDir}: it has uncommitted changes. ` +
          `It was preserved so no work is lost; commit, stash, or remove it by hand, then retry.`,
      )
    }

    // Proven clean and a real worktree: safe to remove.
    await exec("git", ["worktree", "remove", "--force", worktreeDir], { cwd: baseDir })
  }

  /** Commits on the teammate branch that are not yet in the base. */
  private static async commitsAhead(
    baseDir: string,
    sandbox: WorktreeSandbox,
  ): Promise<number> {
    const base = sandbox.baseCommit || sandbox.baseBranch
    const { stdout } = await exec(
      "git",
      ["rev-list", "--count", `${base}..${sandbox.branchName}`],
      { cwd: baseDir },
    )
    return Number.parseInt(stdout.trim(), 10) || 0
  }

  static async createSandbox(
    baseDir: string,
    teamName: string,
    taskId: string,
  ): Promise<WorktreeSandbox> {
    const baseBranch = await this.getCurrentBranch(baseDir)
    if (baseBranch === "HEAD") {
      throw new Error(
        `Refusing to create a separate work folder (git worktree) from detached HEAD. ` +
          `Check out a branch first, then retry.`,
      )
    }
    const sanitizedTeam = teamName.toLowerCase().replace(/[^a-z0-9]/g, "-")
    const shortId = taskId.replace(/[^a-z0-9]/gi, "").slice(-6)
    const branchName = `agent/${sanitizedTeam}-${shortId}`

    const worktreeDir = path.join(baseDir, ".opencode", "worktrees", `${sanitizedTeam}-${shortId}`)
    await this.ensureWorktreesIgnored(baseDir)
    await fs.mkdir(path.dirname(worktreeDir), { recursive: true })

    // Clean up any stale worktree or branch with identical name.
    // A stale worktree is removed only when proven clean; dirty or
    // unusable stale folders are preserved and this throws clearly.
    // Only a fully merged branch is deleted (-d, never -D): a stale branch
    // with unmerged commits is kept, and creating the sandbox then fails
    // clearly instead of destroying that work.
    await this.removeStaleWorktreeIfClean(baseDir, worktreeDir)
    try {
      await exec("git", ["branch", "-d", branchName], { cwd: baseDir })
    } catch {}

    const { stdout: headOut } = await exec("git", ["rev-parse", "HEAD"], { cwd: baseDir })
    const baseCommit = headOut.trim()

    // Create the worktree on a new branch branched off HEAD
    await exec("git", ["worktree", "add", "-b", branchName, worktreeDir, "HEAD"], { cwd: baseDir })

    return {
      worktreePath: worktreeDir,
      branchName,
      baseBranch,
      baseCommit,
    }
  }

  /**
   * Stage and commit uncommitted teammate work, excluding secret files.
   * Returns true when a commit was made. Secret-only changes are left
   * uncommitted in the worktree and never enter git history.
   */
  private static async autoCommit(
    worktreePath: string,
    commitMessage: string,
  ): Promise<boolean> {
    const { stdout: status } = await exec("git", ["status", "--porcelain"], {
      cwd: worktreePath,
    })
    if (status.trim().length === 0) return false

    await exec("git", ["add", "-A", "--", ".", ...SECRET_EXCLUSIONS], {
      cwd: worktreePath,
    })
    // .env.example carries no secrets, so allow it back in (root and nested).
    for (const spec of [".env.example", ":(glob)**/.env.example"]) {
      try {
        await exec("git", ["add", "--", spec], { cwd: worktreePath })
      } catch {
        // No matching file; nothing to add.
      }
    }

    const { stdout: staged } = await exec("git", ["diff", "--cached", "--name-only"], {
      cwd: worktreePath,
    })
    const stagedPaths = staged.split("\n").map((p) => p.trim()).filter(Boolean)
    // Belt and braces: unstage anything secret that still slipped through.
    const secretStaged = stagedPaths.filter(isSecretPath)
    if (secretStaged.length > 0) {
      await exec("git", ["restore", "--staged", "--", ...secretStaged], {
        cwd: worktreePath,
      }).catch(async () => {
        await exec("git", ["reset", "-q", "--", ...secretStaged], { cwd: worktreePath })
      })
    }
    if (stagedPaths.length - secretStaged.length === 0) {
      // Only secret files changed (or nothing stageable): do not commit.
      return false
    }

    await exec("git", ["commit", "-m", commitMessage], { cwd: worktreePath })
    return true
  }

  static async reconcileAndCleanup(
    baseDir: string,
    sandbox: WorktreeSandbox,
    commitMessage: string,
  ): Promise<ReconcileResult> {
    const { worktreePath, branchName, baseBranch } = sandbox

    try {
      // 1. Commit any uncommitted teammate work (secret files excluded).
      await this.autoCommit(worktreePath, commitMessage)

      // 2. Work exists if the teammate branch is ahead of the base, even
      //    when the worktree is clean because the teammate already
      //    committed its own work. Checking only for uncommitted changes
      //    here used to throw that committed work away.
      const ahead = await this.commitsAhead(baseDir, sandbox)
      if (ahead === 0) {
        // autoCommit skips secret files; if anything remains dirty in the
        // worktree, preserve it instead of deleting secret-only changes.
        const { stdout: remainingStatus } = await exec(
          "git",
          ["status", "--porcelain", "--untracked-files=all"],
          { cwd: worktreePath },
        )
        const remaining = dirtyPaths(remainingStatus)
        if (remaining.length > 0) {
          return {
            success: false,
            merged: false,
            preserved: true,
            branchName,
            error:
              `Only secret file(s) changed (${remaining.slice(0, 5).join(", ")}) and were not committed or merged. ` +
              `Branch ${branchName} and its worktree were preserved so no work is lost.`,
          }
        }
        await this.discardSandbox(baseDir, sandbox)
        return { success: true, merged: false, branchName }
      }

      const { stdout: hashOut } = await exec("git", ["rev-parse", "HEAD"], {
        cwd: worktreePath,
      })
      const commitHash = hashOut.trim()

      // 2b. Secret files the teammate committed itself must never merge
      //     into the base branch history. autoCommit already excludes
      //     secrets it stages, but a teammate can commit .env directly,
      //     even adding it in one commit and deleting it in a later one.
      const secretPaths = await this.committedSecretPaths(baseDir, sandbox)
      if (secretPaths.length > 0) {
        return {
          success: false,
          merged: false,
          commitHash,
          preserved: true,
          branchName,
          error:
            `Teammate branch ${branchName} contains secret file(s) in its commits (${secretPaths.join(", ")}). ` +
            `Merge refused so secrets do not enter ${baseBranch} history. ` +
            `Branch ${branchName} and its worktree were preserved; remove the secret file(s) from the branch history, then merge by hand.`,
        }
      }

      // 3. Merge safety: only merge into the expected branch, and only
      //    when the main folder has no uncommitted user changes.
      //    Otherwise keep the teammate branch and worktree untouched so
      //    the work can be merged by hand.
      const currentBranch = await this.getCurrentBranch(baseDir)
      if (baseBranch === "HEAD" || currentBranch === "HEAD") {
        return {
          success: false,
          merged: false,
          commitHash,
          preserved: true,
          branchName,
          error:
            `Refusing to merge onto detached HEAD (expected branch "${baseBranch}"). ` +
            `Teammate branch ${branchName} and its worktree were preserved; check out a branch and merge by hand.`,
        }
      }
      if (currentBranch !== baseBranch) {
        return {
          success: false,
          merged: false,
          commitHash,
          preserved: true,
          branchName,
          error:
            `Main folder is on branch "${currentBranch}", not the expected "${baseBranch}". ` +
            `Teammate branch ${branchName} and its worktree were preserved; merge it by hand when ready.`,
        }
      }
      // --untracked-files=all expands untracked folders, so our own
      // .opencode/worktrees/ entries can be filtered out in dirtyPaths
      // instead of collapsing to a single ".opencode/" line.
      const { stdout: baseStatus } = await exec(
        "git",
        ["status", "--porcelain", "--untracked-files=all"],
        { cwd: baseDir },
      )
      const baseDirty = dirtyPaths(baseStatus)
      if (baseDirty.length > 0) {
        return {
          success: false,
          merged: false,
          commitHash,
          preserved: true,
          branchName,
          error:
            `Main folder has uncommitted changes (${baseDirty.slice(0, 5).join(", ")}). ` +
            `Teammate branch ${branchName} and its worktree were preserved; commit or stash your changes, then merge ${branchName} by hand.`,
        }
      }

      // 4. Merge back to the base branch in baseDir.
      try {
        await exec(
          "git",
          ["merge", "--no-ff", "-m", `Merge ${branchName}: ${commitMessage}`, branchName],
          { cwd: baseDir },
        )
      } catch {
        // Conflict: abort cleanly and preserve branch and worktree.
        try {
          await exec("git", ["merge", "--abort"], { cwd: baseDir })
        } catch {}
        return {
          success: false,
          merged: false,
          commitHash,
          preserved: true,
          branchName,
          error:
            `Merge conflict integrating ${branchName} into ${baseBranch}. ` +
            `Merge aborted; branch ${branchName} and its worktree were preserved for manual resolution.`,
        }
      }

      // 5. Successful merge: remove the worktree and delete the branch.
      //    -d only deletes a fully merged branch, so this can never
      //    destroy unmerged commits.
      await exec("git", ["worktree", "remove", "--force", worktreePath], { cwd: baseDir })
      try {
        await exec("git", ["branch", "-d", branchName], { cwd: baseDir })
      } catch {
        // Branch kept rather than force-deleted; the merge already landed.
      }

      return {
        success: true,
        merged: true,
        commitHash,
        branchName,
      }
    } catch (err: any) {
      return {
        success: false,
        merged: false,
        preserved: true,
        branchName,
        error: err?.message || String(err),
      }
    }
  }

  static async discardSandbox(baseDir: string, sandbox: WorktreeSandbox): Promise<DiscardResult> {
    const result: DiscardResult = {
      removedWorktree: false,
      removedBranch: false,
      preservedWorktree: false,
      preservedBranch: false,
    }

    // Preserve uncommitted changes instead of force-removing a dirty worktree.
    let worktreeExists = false
    try {
      await fs.access(sandbox.worktreePath)
      worktreeExists = true
    } catch {}

    if (worktreeExists) {
      let dirty = false
      let statusCheckFailed = false
      try {
        const { stdout } = await exec(
          "git",
          ["status", "--porcelain", "--untracked-files=all"],
          { cwd: sandbox.worktreePath },
        )
        dirty = stdout.trim().length > 0
      } catch {
        statusCheckFailed = true
      }

      if (dirty || statusCheckFailed) {
        result.preservedWorktree = true
        result.preservedBranch = true
        result.reason = dirty
          ? `worktree has uncommitted changes (${sandbox.worktreePath})`
          : `could not inspect worktree state (${sandbox.worktreePath})`
        return result
      }

      try {
        await exec("git", ["worktree", "remove", "--force", sandbox.worktreePath], { cwd: baseDir })
        result.removedWorktree = true
      } catch {
        result.preservedWorktree = true
        result.reason = `could not remove worktree (${sandbox.worktreePath})`
      }
    }

    // Only delete the teammate branch when its commits are contained in
    // the recorded base branch. `git branch -d` alone checks the branch
    // checked out right now (current HEAD), which may be a different
    // branch: it could delete work that never landed in the recorded
    // base, or refuse work that did. So prove containment against the
    // recorded base first; anything unproven (commits not in the base,
    // missing base branch, missing teammate branch) keeps the branch
    // for recovery.
    const { branchName, baseBranch } = sandbox
    if (!branchName || !baseBranch || branchName === baseBranch) return result
    try {
      // Both refs must exist; a missing base means containment cannot be
      // proven, so the teammate branch is preserved.
      await exec("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], {
        cwd: baseDir,
      })
      await exec("git", ["show-ref", "--verify", "--quiet", `refs/heads/${baseBranch}`], {
        cwd: baseDir,
      })
    } catch {
      return result // Branch already missing or base unproven: keep if it exists.
    }
    try {
      // Exit 0 only when every commit on the teammate branch is already
      // in the recorded base branch; exit 1 (throws here) otherwise.
      await exec(
        "git",
        [
          "merge-base",
          "--is-ancestor",
          `refs/heads/${branchName}`,
          `refs/heads/${baseBranch}`,
        ],
        { cwd: baseDir },
      )
    } catch {
      result.preservedBranch = true
      result.reason = result.reason || `branch ${branchName} has unmerged commits not in ${baseBranch}`
      return result // Not proven contained in the recorded base: preserve branch.
    }
    // Containment in the recorded base is proven, so force-deleting is
    // safe even when current HEAD is some other branch that does not
    // contain the work (`branch -d` would wrongly refuse that case).
    try {
      await exec("git", ["branch", "-D", branchName], { cwd: baseDir })
      result.removedBranch = true
    } catch {
      result.preservedBranch = true
    }
    return result
  }
}

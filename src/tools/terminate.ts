import { Schema } from "effect"
import type { Plugin } from "@opencode/plugin"
import { globalTracker } from "../state/tracker.js"
import { WorktreeManager } from "../worktree/manager.js"
import { resolveBaseDir } from "./base-dir.js"

export const TerminateInput = Schema.Struct({
  target: Schema.String.annotate({
    description: "Teammate ID, team name (e.g. 'Frontend'), or 'all' to terminate all running workers",
  }),
})

export function createTerminateTool(ctx: Plugin.Context) {
  return {
    id: "team_terminate",
    name: "team_terminate",
    options: { codemode: false },
    description:
      "Gracefully abort/terminate a running teammate and trigger git worktree cleanup.",
    input: TerminateInput,
    execute: async (input: { target: string }, toolCtx: { sessionID: string }) => {
      const allMembers = globalTracker.list(toolCtx.sessionID)
      const isAll = input.target.toLowerCase() === "all"

      const targets = allMembers.filter((m) => {
        if (m.status !== "running") return false
        if (isAll) return true
        return (
          m.id === input.target ||
          m.sessionId === input.target ||
          m.teamName.toLowerCase() === input.target.toLowerCase()
        )
      })

      if (targets.length === 0) {
        return {
          content: `No active running teammates matched target '${input.target}'.`,
        }
      }

      const terminated: string[] = []
      const preserved: string[] = []
      const baseDir = resolveBaseDir(ctx)

      for (const member of targets) {
        try {
          if (ctx.session.interrupt) {
            await ctx.session.interrupt({ sessionID: member.sessionId } as any)
          }
        } catch {}

        if (member.worktreePath && member.worktreeBranch) {
          const discard = await WorktreeManager.discardSandbox(baseDir, {
            worktreePath: member.worktreePath,
            branchName: member.worktreeBranch,
            baseBranch: member.worktreeBaseBranch || "main",
          })
          if (discard.preservedWorktree || discard.preservedBranch) {
            preserved.push(
              `${member.teamName} (${member.id}): ${discard.reason || `preserved ${member.worktreeBranch}`}`,
            )
          }
        }

        globalTracker.update(member.sessionId, {
          status: "terminated",
          finishedAt: Date.now(),
        })

        terminated.push(`${member.teamName} (${member.id})`)
      }

      const summary =
        preserved.length > 0
          ? `Terminated ${terminated.length} teammate(s): ${terminated.join(", ")}\n` +
            `Preserved worktree/branch for ${preserved.length} teammate(s): ${preserved.join("; ")}`
          : `Terminated and cleaned up ${terminated.length} teammate(s): ${terminated.join(", ")}`

      return { content: summary }
    },
  }
}

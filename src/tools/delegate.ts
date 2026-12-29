import { Schema } from "effect"
import type { Plugin } from "@opencode/plugin"
import { globalTracker, type TeamMember } from "../state/tracker.js"
import { WorktreeManager, type WorktreeSandbox } from "../worktree/manager.js"
import { resolveAgentName } from "../agents/names.js"
import { errorText, findFailure } from "./failure.js"
import { resolveBaseDir } from "./base-dir.js"
import crypto from "node:crypto"

export const DelegateInput = Schema.Struct({
  team_name: Schema.String.annotate({
    description: "Departmental team name (e.g. 'Backend', 'Frontend', 'Security', 'QA', 'DevOps')",
  }),
  agent_type: Schema.String.annotate({
    description:
      "Specialist agent exact display name preferred (e.g. 'Backend Architect'); a lowercase slug (e.g. 'backend-architect') is also accepted and mapped to the exact name; custom agent names are passed through to OpenCode unchanged",
  }),
  prompt: Schema.String.annotate({
    description: "Detailed instructions and requirements for the teammate",
  }),
  worktree: Schema.optional(Schema.Boolean).annotate({
    description: "Whether to run this task in an isolated git worktree (default: false; pass true for tasks modifying files concurrently)",
  }),
})

export function createDelegateTool(ctx: Plugin.Context) {
  return {
    id: "team_delegate",
    name: "team_delegate",
    options: { codemode: false },
    description: "Delegate a task to a departmental teammate with optional git worktree sandboxing.",
    input: DelegateInput,
    execute: async (
      input: { team_name: string; agent_type: string; prompt: string; worktree?: boolean },
      toolCtx: { sessionID: string },
    ) => {
      const taskId = crypto.randomUUID().slice(0, 8)
      const baseDir = resolveBaseDir(ctx)
      const useWorktree = input.worktree === true

      const recordFailure = (agentType: string, agentDisplayName: string | undefined, error: string) => {
        globalTracker.register({
          id: taskId,
          teamName: input.team_name,
          agentType,
          agentDisplayName,
          sessionId: `failed_${taskId}`,
          parentSessionId: toolCtx.sessionID,
          status: "error",
          prompt: input.prompt,
          createdAt: Date.now(),
          finishedAt: Date.now(),
          error,
        })
      }

      // OpenCode lists agents by display name; resolve slug/display/loose input
      // to the exact curated name. On a map miss, pass the raw trimmed input
      // through unchanged (display names are case-sensitive, so no
      // lowercasing or slugifying) and let OpenCode decide: custom or
      // user-defined agents keep working, and a genuinely unknown agent
      // still fails plainly below via session creation error, failure
      // outcome, or empty deliverable. Never a fake "Completed".
      const rawAgentType = (input.agent_type || "").trim()
      if (!rawAgentType) {
        const error = "No agent name was given. Use the specialist's exact display name (e.g. 'Backend Architect'); a lowercase slug (e.g. 'backend-architect') is also accepted."
        recordFailure(input.agent_type, undefined, error)
        return {
          content: `[Teammate Failed] ${input.team_name} (${input.agent_type}): ${error}`,
        }
      }
      const resolved = resolveAgentName(rawAgentType)
      const targetAgentId = resolved?.slug ?? rawAgentType
      const targetAgentName = resolved?.displayName ?? rawAgentType

      let sandbox: WorktreeSandbox | undefined
      let workDir = baseDir

      if (useWorktree) {
        try {
          sandbox = await WorktreeManager.createSandbox(baseDir, input.team_name, taskId)
          workDir = sandbox.worktreePath
        } catch (err: any) {
          // Never fall back to the main folder: the user asked for isolation.
          const error = `Could not create a separate work folder (git worktree), so the task was not started: ${errorText(err)}`
          recordFailure(targetAgentId, targetAgentName, error)
          return {
            content: `[Teammate Failed] ${input.team_name} (${targetAgentName}): ${error}`,
          }
        }
      }

      // Create child session via OpenCode v2 session API, using the exact
      // display name OpenCode knows the agent by.
      let childSession: any
      try {
        childSession = await ctx.session.create({
          agent: targetAgentName,
          parentID: toolCtx.sessionID,
          location: { directory: workDir },
        } as any)
      } catch (err: any) {
        if (sandbox) {
          await WorktreeManager.discardSandbox(baseDir, sandbox)
        }
        const error = `Failed to spawn teammate session: ${errorText(err)}`
        recordFailure(targetAgentId, targetAgentName, error)
        return {
          content: `[Teammate Failed] ${input.team_name} (${targetAgentName}): ${error}`,
        }
      }

      const sessionId = childSession?.id || `sess_${taskId}`
      const memberRecord: TeamMember = {
        id: taskId,
        teamName: input.team_name,
        agentType: targetAgentId,
        agentDisplayName: targetAgentName,
        sessionId,
        parentSessionId: toolCtx.sessionID,
        status: "running",
        prompt: input.prompt,
        worktreePath: sandbox?.worktreePath,
        worktreeBranch: sandbox?.branchName,
        worktreeBaseBranch: sandbox?.baseBranch,
        createdAt: Date.now(),
      }
      globalTracker.register(memberRecord)

      const fail = (error: string) => {
        globalTracker.update(sessionId, {
          status: "error",
          finishedAt: Date.now(),
          error,
        })
        const preserved = sandbox
          ? `\n[Git]: Separate work folder (git worktree) preserved at ${sandbox.worktreePath} on branch ${sandbox.branchName} so no work is lost.`
          : ""
        return {
          content: `[Teammate Failed] ${input.team_name} (${targetAgentName}): ${error}${preserved}`,
        }
      }

      try {
        // Move the child session into its separate work folder before
        // prompting. Live testing proved session.create with parentID
        // ignores the requested location (child stays in the parent
        // project folder, so teammates wrote and committed directly in
        // the main project and reconcile saw an empty worktree).
        // session.move actually changes the child location. If the move
        // fails, the prompt is never sent: isolation was requested, so
        // the teammate must not run in the main folder. The member
        // record is already registered with the sandbox fields, so the
        // preserved worktree stays visible to status/terminate.
        let promptText = input.prompt
        if (sandbox) {
          await ctx.session.move({ sessionID: sessionId, directory: sandbox.worktreePath } as any)
          promptText =
            `Your working directory is ${sandbox.worktreePath}. ` +
            `Make all file changes inside that directory only, using relative paths.\n\n` +
            input.prompt
        }

        // Dispatch task text to subagent (OpenCode v2 SessionPromptInput takes 'text')
        const promptResult = await ctx.session.prompt({
          sessionID: sessionId,
          text: promptText,
        } as any)

        const promptFailure = findFailure(promptResult)
        if (promptFailure) return fail(promptFailure)

        // A wait rejection/timeout alone is not proof the teammate failed:
        // it may have finished and left a valid deliverable. Record it and
        // still inspect the session context; fail only on an explicit
        // failure signal or when no deliverable exists.
        let waitError: string | undefined
        if ((ctx.session as any)?.wait) {
          try {
            await (ctx.session as any).wait({ sessionID: sessionId })
          } catch (err: any) {
            waitError = errorText(err)
          }
        }

        let deliverableText =
          (typeof (promptResult as any)?.text === "string" && (promptResult as any).text) ||
          (typeof (promptResult as any)?.content === "string" && (promptResult as any).content) ||
          ""

        // Inspect session context for the final assistant deliverable text
        // and for a real failure outcome (e.g. idle outcome "failed").
        // A context() throw is likewise non-fatal when the prompt result
        // already carries valid text.
        let contextError: string | undefined
        if (ctx.session?.context) {
          let messages: any
          try {
            messages = await ctx.session.context({ sessionID: sessionId } as any)
          } catch (err: any) {
            contextError = errorText(err)
          }
          if (Array.isArray(messages)) {
            // OpenCode records an `idle` marker at the end of each turn, so
            // check only the latest idle marker and any messages after it.
            // Earlier recovered errors from a prior turn must not fail a run
            // whose latest idle outcome succeeded.
            let lastIdleIndex = -1
            for (let i = messages.length - 1; i >= 0; i--) {
              if (messages[i]?.type === "idle") {
                lastIdleIndex = i
                break
              }
            }
            if (lastIdleIndex >= 0) {
              const idleFailure = findFailure(messages[lastIdleIndex])
              if (idleFailure) return fail(idleFailure)
            }
            for (let i = lastIdleIndex + 1; i < messages.length; i++) {
              const msg = messages[i]
              const failure = findFailure(msg)
              if (failure) return fail(failure)
              if (Array.isArray((msg as any)?.content)) {
                for (const part of (msg as any).content) {
                  if (part?.type === "error") return fail(errorText(part.error || part.text || part))
                }
              }
            }
            for (let i = messages.length - 1; i >= 0; i--) {
              const msg = messages[i]
              if (msg?.type === "assistant" && Array.isArray(msg.content)) {
                const textParts = msg.content
                  .filter((p: any) => p?.type === "text" && typeof p?.text === "string")
                  .map((p: any) => p.text)
                if (textParts.length > 0) {
                  deliverableText = textParts.join("\n")
                  break
                }
              }
            }
          }
        }

        if (!deliverableText.trim()) {
          const causes = [
            waitError ? `waiting for the teammate failed: ${waitError}` : "",
            contextError ? `reading the teammate session failed: ${contextError}` : "",
          ].filter(Boolean)
          return fail(
            "Teammate produced no reply text, so the task cannot be counted as completed." +
              (causes.length > 0 ? ` (${causes.join("; ")})` : ""),
          )
        }

        // If a worktree was used, reconcile and merge changes back to base branch
        let reconcileNotice = ""
        let reconcileError: string | undefined
        if (sandbox) {
          const shortDesc = input.prompt.replace(/\s+/g, " ").slice(0, 60)
          const reconcile = await WorktreeManager.reconcileAndCleanup(
            baseDir,
            sandbox,
            `feat(${input.team_name.toLowerCase()}): ${shortDesc}`,
          )

          const branch = reconcile.branchName || sandbox.branchName
          if (reconcile.merged) {
            reconcileNotice = `\n[Git]: Merged branch ${branch} into ${sandbox.baseBranch}; separate work folder cleaned up.`
          } else if (reconcile.error) {
            reconcileError = reconcile.error
            const state = reconcile.preserved
              ? `branch ${branch} was NOT merged and is preserved for manual recovery`
              : `branch ${branch} was NOT merged`
            reconcileNotice = `\n[Git Warning]: ${state}. ${reconcile.error}`
          } else {
            reconcileNotice = `\n[Git]: No file modifications detected on branch ${branch}; nothing merged, separate work folder discarded.`
          }
        }

        globalTracker.update(sessionId, {
          status: "completed",
          finishedAt: Date.now(),
          deliverable: deliverableText,
          ...(reconcileError ? { error: reconcileError } : {}),
        })

        const header = reconcileError
          ? `[Teammate Completed - Changes Not Merged]`
          : `[Teammate Completed]`

        return {
          content: `${header} ${input.team_name} (${targetAgentName}):\n${deliverableText}${reconcileNotice}`,
        }
      } catch (err: any) {
        return fail(errorText(err))
      }
    },
  }
}

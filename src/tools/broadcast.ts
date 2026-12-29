import { Schema } from "effect"
import type { Plugin } from "@opencode/plugin"
import { globalTracker } from "../state/tracker.js"
import { errorText, findFailure } from "./failure.js"

export const BroadcastInput = Schema.Struct({
  message: Schema.String.annotate({
    description: "Guidance or steering message to broadcast to active teammates",
  }),
  team_name: Schema.optional(Schema.String).annotate({
    description: "Limit broadcast to a specific department, or omit to broadcast to all running teammates",
  }),
})

export function createBroadcastTool(ctx: Plugin.Context) {
  return {
    id: "team_broadcast",
    name: "team_broadcast",
    options: { codemode: false },
    description: "Broadcast steering instructions to active teammates simultaneously.",
    input: BroadcastInput,
    execute: async (
      input: { message: string; team_name?: string },
      toolCtx: { sessionID: string },
    ) => {
      const allMembers = globalTracker.list(toolCtx.sessionID)
      const running = allMembers.filter((m) => {
        if (m.status !== "running") return false
        if (input.team_name && m.teamName.toLowerCase() !== input.team_name.toLowerCase()) {
          return false
        }
        return true
      })

      if (running.length === 0) {
        return {
          content: "No matching running teammates found to receive the broadcast.",
        }
      }

      const label = (m: (typeof running)[number]) =>
        `${m.teamName} (${m.agentDisplayName || m.agentType})`

      const results = await Promise.allSettled(
        running.map(async (m) => {
          const result = await ctx.session.prompt({
            sessionID: m.sessionId,
            text: `[Broadcast from Orchestrator]: ${input.message}`,
          } as any)
          // A prompt can resolve while still carrying a failure signal
          // (outcome "failed"/"error" or an error field). That counts as
          // failed delivery, same as delegate treats it.
          const failure = findFailure(result)
          if (failure) throw new Error(failure)
          return m
        }),
      )

      const notified: string[] = []
      const failed: string[] = []
      results.forEach((r, i) => {
        if (r.status === "fulfilled") {
          notified.push(label(running[i]))
        } else {
          failed.push(`${label(running[i])}: ${errorText(r.reason)}`)
        }
      })

      let content = `Broadcast delivered to ${notified.length} teammate(s)`
      if (notified.length > 0) content += `: ${notified.join(", ")}`
      if (failed.length > 0) {
        content += `\nBroadcast failed for ${failed.length} teammate(s): ${failed.join("; ")}`
      }
      return { content }
    },
  }
}

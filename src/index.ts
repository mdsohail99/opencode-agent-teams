import { Plugin } from "@opencode/plugin"
import { createDelegateTool } from "./tools/delegate.js"
import { createStatusTool } from "./tools/status.js"
import { createBroadcastTool } from "./tools/broadcast.js"
import { createTerminateTool } from "./tools/terminate.js"
import { globalTracker } from "./state/tracker.js"
import fs from "node:fs"
import path from "node:path"

export const AGENT_TEAMS_ORCHESTRATION_RULES = `
<!-- agent-teams-orchestration:start -->
# Department Team-Lead Orchestration (Agent-Teams v2)

The swarm is organized into departments led by Orchestrators (Backend, Frontend, Security, DevOps, AI & Data, QA).

## Swarm Protocol:
1. \`team_delegate\`, \`team_status\`, \`team_broadcast\` and \`team_terminate\` are direct tools; call them directly. Prefer \`team_delegate\` for file-writing work, separate folders (git worktrees), and tracked work. Native \`subagent\` is fine for read-only parallel leads/specialists.
2. In native \`subagent\` (\`agent\`), the name must be the exact display name (e.g. "Backend", "Backend Architect"), never a lowercase slug (never "backend" or "backend-architect"); slugs fail with "Unknown agent". In \`team_delegate\` (\`agent_type\`), prefer the exact display name (e.g. "Backend Architect"); a lowercase slug (e.g. "backend-architect") is also accepted and mapped to the exact name by the tool.
3. Monitor progress non-blockingly using \`team_status\`; broadcast steering guidance with \`team_broadcast\`; gracefully terminate tasks with \`team_terminate\`.
4. Upon task completion, changes in the worktree are automatically committed and merged into the base branch.
5. Depth = 2 (subagent_depth: 2): root is coordinator, not worker — multi-part, multi-file or multi-department tasks must be delegated to leads, never done by root itself; only trivial single questions/edits may be done directly. Leads must actually delegate parts to specialists (in parallel where independent). Root must never tell a lead no fan-out is needed; that decision is the lead's, default fan-out for multi-part work.
<!-- agent-teams-orchestration:end -->
`

/**
 * Checks experimental.subagent_depth in an opencode.json settings file and
 * warns plainly when it is missing or too low. This never writes to the
 * file: the installer sets the value, and rewriting a user's settings on
 * load could lose comments or formatting that plain JSON cannot hold.
 */
function warnIfSubagentDepthMissing(filePath: string) {
  try {
    if (!fs.existsSync(filePath)) return
    let parsed: any
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, "utf-8"))
    } catch {
      console.warn(
        `[agent-teams] Could not read ${filePath} as plain JSON, so the team depth setting ` +
          `(experimental.subagent_depth) was not checked. Nothing was changed. ` +
          `If department leads cannot delegate to specialists, add "experimental": { "subagent_depth": 2 } by hand.`
      )
      return
    }
    if (!parsed || typeof parsed !== "object") return
    const depth = parsed.experimental?.subagent_depth
    if (typeof depth !== "number" || depth < 2) {
      console.warn(
        `[agent-teams] Team depth is not set high enough in ${filePath} ` +
          `(experimental.subagent_depth is ${depth ?? "missing"}, needs 2). ` +
          `Department leads may not be able to delegate to specialists. ` +
          `Run the Agent Teams installer, or add "experimental": { "subagent_depth": 2 } by hand. ` +
          `Nothing was changed automatically.`
      )
    }
  } catch {
    // Non-fatal safety guard: a warning check must never break loading.
  }
}

export default Plugin.define({
  id: "agent-teams",
  async setup(ctx: Plugin.Context) {
    // 0. Warn (never rewrite) if the team depth setting is missing or
    // too low in the local and config-dir opencode.json. The installer
    // is the one place that writes this setting, with a backup.
    const configPaths = new Set<string>([path.resolve(process.cwd(), "opencode.json")])
    if (process.env.OPENCODE_CONFIG_DIR) {
      configPaths.add(path.join(process.env.OPENCODE_CONFIG_DIR, "opencode.json"))
    } else {
      const homeDir = process.env.USERPROFILE || process.env.HOME || ""
      if (homeDir) {
        configPaths.add(path.join(homeDir, ".config", "opencode", "opencode.json"))
      }
    }
    for (const configPath of configPaths) {
      warnIfSubagentDepthMissing(configPath)
    }

    // 1. Register Swarm Tools (team_delegate, team_status, team_broadcast, team_terminate)
    ctx.tool.transform((editor: any) => {
      editor.add(createDelegateTool(ctx))
      editor.add(createStatusTool(ctx))
      editor.add(createBroadcastTool(ctx))
      editor.add(createTerminateTool(ctx))
    })

    // 2. Register Clean, Non-Conflicting Slash Commands
    if (ctx.command?.transform) {
      ctx.command.transform((editor: any) => {
        editor.add({
          name: "team",
          description: "Display live hierarchical swarm status tree and active worktrees",
          execute: async (inv: any) => {
            const tree = globalTracker.formatTree(inv.sessionID)
            await ctx.session.prompt({
              sessionID: inv.sessionID,
              text: `Please display the following active swarm status to the user:\n\`\`\`\n${tree}\n\`\`\``,
            } as any)
          },
        })

        editor.add({
          name: "team-status",
          description: "Inspect swarm progress and active teammate worktrees",
          execute: async (inv: any) => {
            const tree = globalTracker.formatTree(inv.sessionID)
            await ctx.session.prompt({
              sessionID: inv.sessionID,
              text: `Teammate status report:\n\`\`\`\n${tree}\n\`\`\``,
            } as any)
          },
        })

        editor.add({
          name: "team-stop",
          description: "Halt all running teammates in the swarm and clean up worktrees",
          execute: async (inv: any) => {
            const tool = createTerminateTool(ctx)
            const res = await tool.execute({ target: "all" }, { sessionID: inv.sessionID })
            await ctx.session.prompt({
              sessionID: inv.sessionID,
              text: `Swarm termination executed:\n${res.content}`,
            } as any)
          },
        })
      })
    }

    // 3. Inject Orchestration System Rules to Agent-Teams
    if (ctx.agent?.transform) {
      ctx.agent.transform((editor: any) => {
        const agentTeams = editor.get("Agent-Teams") || editor.get("agent-teams")
        if (agentTeams && agentTeams.instructions) {
          agentTeams.instructions += `\n\n${AGENT_TEAMS_ORCHESTRATION_RULES}`
        }
      })
    }
  },
})

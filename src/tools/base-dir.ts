import path from "node:path"
import type { Plugin } from "@opencode/plugin"

/**
 * The project folder teammates work in. This must come from the plugin
 * context location (the session/project directory OpenCode loaded the
 * plugin for), NOT process.cwd(): OpenCode runs as a background server
 * whose working directory is wherever it was first started, which is
 * often the user's home folder, not the project. Live testing proved
 * worktree delegation failed with "not a git repository" for exactly
 * that reason. process.cwd() remains only as a last-resort fallback.
 */
export function resolveBaseDir(ctx: Plugin.Context): string {
  const directory = (ctx as any)?.location?.directory
  if (typeof directory === "string" && directory.trim()) {
    return path.resolve(directory)
  }
  return process.cwd()
}

#!/usr/bin/env node
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { fileURLToPath } from "node:url"
import readline from "node:readline/promises"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, "..")

const args = process.argv.slice(2)
const binName = path.basename(process.argv[1] || "")

const PACKAGE_NAME = "@mdsohail99/opencode-agent-teams"
const SUBAGENT_DEPTH = 2

let cliVersion = ""
try {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(rootDir, "package.json"), "utf-8"))
  cliVersion = pkg.version || ""
} catch {}

// ANSI styling
const c = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  white: "\x1b[37m",
}

function normalizePluginRef(p) {
  return typeof p === "string"
    ? p
        .replace(/\\/g, "/")
        .replace(/\/+$/, "")
        .replace(/^([A-Za-z]):\//, (_, d) => `${d.toLowerCase()}:/`)
    : p
}

// Only Agent Teams' own entries: the exact npm package name (optionally
// version-pinned), this package's folder, or an installed copy of this
// package under node_modules. Anything else, including unrelated entries
// that merely contain words like "orchestration", is not ours.
function isOurPluginEntry(p) {
  if (typeof p !== "string") return false
  const ref = normalizePluginRef(p)
  if (ref === PACKAGE_NAME || ref.startsWith(PACKAGE_NAME + "@")) return true
  if (ref === normalizePluginRef(rootDir)) return true
  if (ref.endsWith("/node_modules/" + PACKAGE_NAME)) return true
  return false
}

function pluginEntryKind(p) {
  if (!isOurPluginEntry(p)) return null
  const ref = normalizePluginRef(p)
  if (ref === PACKAGE_NAME || ref.startsWith(PACKAGE_NAME + "@")) return "npm"
  return "local"
}

// The manifest records the exact plugin entry the installer registered.
// That recorded entry is removable on uninstall even when uninstall runs
// from a different checkout folder than the one that installed it, so the
// current folder no longer matches. Comparison is exact after path
// normalisation (slashes and trailing slashes), never a substring match.
function isRecordedPluginEntry(p, manifest) {
  if (typeof p !== "string" || typeof manifest?.pluginRef !== "string") return false
  return normalizePluginRef(p) === normalizePluginRef(manifest.pluginRef)
}

function isRemovablePluginEntry(p, manifest) {
  return isOurPluginEntry(p) || isRecordedPluginEntry(p, manifest)
}

// Read an existing config without ever guessing. Returns { config } on
// success, { config: null } when the file does not exist, or { error }
// when it exists but cannot be read as plain JSON (broken, or JSONC with
// comments). Callers must stop and change nothing on error.
function readExistingConfig(configPath) {
  if (!fs.existsSync(configPath)) return { config: null }
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, "utf-8"))
  } catch (err) {
    return { error: err }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { error: new Error("top level is not a JSON object") }
  }
  if (parsed.plugins !== undefined && !Array.isArray(parsed.plugins)) {
    return { error: new Error('"plugins" is not a list') }
  }
  if (
    parsed.experimental !== undefined &&
    (!parsed.experimental || typeof parsed.experimental !== "object" || Array.isArray(parsed.experimental))
  ) {
    return { error: new Error('"experimental" is not an object') }
  }
  return { config: parsed }
}

function configReadErrorMessage(configPath, err) {
  return [
    `Could not read your existing settings file (opencode.json): ${configPath}`,
    `Reason: ${err.message}`,
    "It may be broken, or it may contain comments (JSONC), which plain JSON cannot hold.",
    "Nothing was changed. Please fix the file, or add Agent Teams to it by hand, then run this again.",
  ].join("\n")
}

// Save a timestamped copy beside the config before changing it.
function backupConfig(configPath) {
  if (!fs.existsSync(configPath)) return null
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const backupPath = `${configPath}.${stamp}.bak`
  fs.copyFileSync(configPath, backupPath)
  return backupPath
}

// Write config only when it actually changes, backing up first.
function writeConfig(configPath, config) {
  const next = JSON.stringify(config, null, 2) + "\n"
  if (fs.existsSync(configPath) && fs.readFileSync(configPath, "utf-8") === next) {
    return null
  }
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  const backupPath = backupConfig(configPath)
  fs.writeFileSync(configPath, next, "utf-8")
  return backupPath
}

function readManifest(manifestPath) {
  try {
    if (fs.existsSync(manifestPath)) {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"))
      if (manifest && typeof manifest === "object") return manifest
    }
  } catch {}
  return null
}

function resolveConfigRoot(globalMode = true) {
  if (globalMode) {
    if (process.env.OPENCODE_CONFIG_DIR) {
      return path.resolve(process.env.OPENCODE_CONFIG_DIR)
    }
    return path.join(os.homedir(), ".config", "opencode")
  }
  return process.cwd()
}

function getShippedAgents() {
  const shipped = []
  const sourceAgentsDir = path.resolve(rootDir, "agents")
  if (!fs.existsSync(sourceAgentsDir)) return shipped

  function scan(dir) {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, item.name)
      if (item.isDirectory()) {
        scan(p)
      } else if (item.isFile() && item.name.endsWith(".md")) {
        shipped.push({
          name: item.name,
          sourcePath: p,
        })
      }
    }
  }
  scan(sourceAgentsDir)
  return shipped
}

function getStatus(globalMode = true) {
  const targetDir = resolveConfigRoot(globalMode)
  const configPath = path.resolve(targetDir, "opencode.json")
  const agentsDir = globalMode
    ? path.resolve(targetDir, "agents")
    : path.resolve(targetDir, ".opencode", "agents")

  let configExists = false
  let configError = null
  let subagentDepth = null
  let isPluginRegistered = false
  let pluginRef = null
  let pluginKind = null
  let agentCount = 0
  let installedVersion = null

  if (fs.existsSync(configPath)) {
    configExists = true
    const { config: parsed, error } = readExistingConfig(configPath)
    if (error) {
      configError = error.message
    } else if (parsed) {
      subagentDepth = parsed.experimental?.subagent_depth ?? parsed.subagent_depth ?? null
      if (Array.isArray(parsed.plugins)) {
        pluginRef = parsed.plugins.find((entry) => isOurPluginEntry(entry)) ?? null
        isPluginRegistered = pluginRef !== null
        pluginKind = pluginRef ? pluginEntryKind(pluginRef) : null
      }
    }
  }

  if (fs.existsSync(agentsDir)) {
    try {
      agentCount = fs.readdirSync(agentsDir).filter((f) => f.endsWith(".md")).length
    } catch {}
  }

  const manifestPath = path.resolve(agentsDir, ".agent-teams-manifest.json")
  if (fs.existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"))
      if (manifest.version) {
        installedVersion = manifest.version
      }
    } catch {}
  }

  const isInstalled = isPluginRegistered && agentCount > 0
  return {
    targetDir,
    configPath,
    agentsDir,
    configExists,
    configError,
    subagentDepth,
    pluginRef,
    pluginKind,
    isPluginRegistered,
    agentCount,
    installedVersion,
    cliVersion,
    isInstalled,
  }
}

async function doInstall(globalMode = true) {
  const targetDir = resolveConfigRoot(globalMode)
  const configPath = path.resolve(targetDir, "opencode.json")
  const agentsTargetDir = globalMode
    ? path.resolve(targetDir, "agents")
    : path.resolve(targetDir, ".opencode", "agents")
  const manifestPath = path.resolve(agentsTargetDir, ".agent-teams-manifest.json")

  console.log(`\n${c.cyan}Installing Agent-Teams (${globalMode ? "Global" : "Local"})...${c.reset}`)
  console.log(`${c.dim}Target directory: ${targetDir}${c.reset}`)

  // Never replace a settings file we cannot read. Stop before any change.
  const { config: existingConfig, error: configError } = readExistingConfig(configPath)
  if (configError) {
    console.error(`\n${c.red}✗ Install stopped.${c.reset} ${configReadErrorMessage(configPath, configError)}\n`)
    return false
  }

  const config = existingConfig ?? {
    $schema: "https://opencode.ai/config.json",
    experimental: {},
    plugins: [],
  }

  // Depth setting ownership: a user's own numeric value of 2 or more is
  // left exactly as it is and is not installer-owned. The installer only
  // writes 2 when the setting is missing or below 2, and records any
  // prior value in the manifest so uninstall can restore it instead of
  // destroying a user-owned setting.
  const previousManifest = readManifest(manifestPath)
  const hasExperimentalDepth =
    !!config.experimental &&
    typeof config.experimental === "object" &&
    Object.prototype.hasOwnProperty.call(config.experimental, "subagent_depth")
  const hasTopLevelDepth = Object.prototype.hasOwnProperty.call(config, "subagent_depth")
  const hasPreviousDepth = hasExperimentalDepth || hasTopLevelDepth
  const previousDepth = hasExperimentalDepth
    ? config.experimental.subagent_depth
    : hasTopLevelDepth
      ? config.subagent_depth
      : null
  delete config.subagent_depth
  if (!config.experimental || typeof config.experimental !== "object") {
    config.experimental = {}
  }

  let installerSetSubagentDepth
  let recordedPreviousDepth = null
  let effectiveDepth
  if (typeof previousDepth === "number" && Number.isFinite(previousDepth) && previousDepth >= SUBAGENT_DEPTH) {
    // Keep the user's value. It stays installer-owned only when it is
    // exactly the 2 a previous install recorded as its own; a higher
    // value, or a 2 the user set themselves, belongs to the user.
    effectiveDepth = previousDepth
    config.experimental.subagent_depth = previousDepth
    if (previousDepth === SUBAGENT_DEPTH && previousManifest?.installerSetSubagentDepth === true) {
      installerSetSubagentDepth = true
      recordedPreviousDepth = previousManifest.previousSubagentDepth ?? null
    } else {
      installerSetSubagentDepth = false
    }
  } else {
    effectiveDepth = SUBAGENT_DEPTH
    config.experimental.subagent_depth = SUBAGENT_DEPTH
    installerSetSubagentDepth = true
    if (hasPreviousDepth) {
      // Prior value below 2 (or not a number): remember it so uninstall
      // restores it rather than deleting the setting outright.
      recordedPreviousDepth = previousDepth
    } else if (previousManifest?.installerSetSubagentDepth === true) {
      // Re-install after the installer-added setting was removed by hand:
      // keep the originally recorded prior value.
      recordedPreviousDepth = previousManifest.previousSubagentDepth ?? null
    }
  }

  const isLocalDev = fs.existsSync(path.join(rootDir, ".git"))
  const pluginRef = isLocalDev
    ? rootDir.replace(/\\/g, "/")
    : PACKAGE_NAME

  if (!Array.isArray(config.plugins)) {
    config.plugins = []
  }
  // Remove only our own stale entries (for example an old temporary
  // download folder, npx cache, or the exact entry a previous install
  // recorded in the manifest from a different local checkout), then
  // register the current one.
  config.plugins = config.plugins.filter((entry) => {
    if (!isRemovablePluginEntry(entry, previousManifest)) return true
    return normalizePluginRef(entry) === normalizePluginRef(pluginRef)
  })
  if (!config.plugins.some((entry) => normalizePluginRef(entry) === normalizePluginRef(pluginRef))) {
    config.plugins.push(pluginRef)
  }

  const backupPath = writeConfig(configPath, config)
  if (backupPath) {
    console.log(`  ${c.dim}Backed up your previous settings to ${backupPath}${c.reset}`)
  }
  console.log(`  ${c.green}✓${c.reset} Configured opencode.json (experimental.subagent_depth: ${effectiveDepth}, plugin: ${pluginRef})`)
  if (!installerSetSubagentDepth) {
    console.log(`  ${c.dim}Left your existing experimental.subagent_depth (${effectiveDepth}) unchanged.${c.reset}`)
  }
  if (isLocalDev) {
    console.log(`  ${c.yellow}Note:${c.reset} this points at a local folder on this computer (dev install), not the published npm package.`)
  }

  const shippedAgents = getShippedAgents()
  if (shippedAgents.length > 0) {
    fs.mkdirSync(agentsTargetDir, { recursive: true })
    const installedList = []

    for (const agent of shippedAgents) {
      const dest = path.resolve(agentsTargetDir, agent.name)
      fs.copyFileSync(agent.sourcePath, dest)
      installedList.push(agent.name)
    }

    // Remember whether the depth setting came from us, and any prior
    // value it replaced, so uninstall can restore the user's setting
    // instead of destroying it.
    fs.writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          plugin: PACKAGE_NAME,
          version: cliVersion,
          pluginRef,
          pluginKind: isLocalDev ? "local" : "npm",
          installerSetSubagentDepth,
          previousSubagentDepth: recordedPreviousDepth,
          files: installedList,
        },
        null,
        2
      ),
      "utf-8"
    )
    console.log(`  ${c.green}✓${c.reset} Installed ${installedList.length} curated agents (v${cliVersion}) into ${agentsTargetDir}`)
  }

  console.log(`\n${c.green}${c.bold}✓ Setup complete!${c.reset} Launch OpenCode with ${c.bold}opencode${c.reset} and select agent-teams.\n`)
  return true
}

async function doUninstall(globalMode = true) {
  const targetDir = resolveConfigRoot(globalMode)
  const configPath = path.resolve(targetDir, "opencode.json")
  const agentsTargetDir = globalMode
    ? path.resolve(targetDir, "agents")
    : path.resolve(targetDir, ".opencode", "agents")
  const manifestPath = path.resolve(agentsTargetDir, ".agent-teams-manifest.json")
  const manifest = readManifest(manifestPath)

  console.log(`\n${c.yellow}Uninstalling Agent-Teams (${globalMode ? "Global" : "Local"})...${c.reset}`)
  console.log(`${c.dim}Target directory: ${targetDir}${c.reset}`)

  if (fs.existsSync(configPath)) {
    const { config, error } = readExistingConfig(configPath)
    if (error) {
      // Stop before deleting anything. Removing the agent files while
      // the plugin entry stays registered would leave a half-uninstalled
      // state that is hard to reason about or retry.
      console.error(
        `\n${c.red}✗ Uninstall stopped.${c.reset} Your settings file could not be read: ${configPath}\n` +
          `  Reason: ${error.message}\n` +
          `  Nothing was removed: the agent files, the install record, and your settings file are all unchanged.\n` +
          `  Agent Teams may still be listed as a plugin in that file. Please fix the file, then run uninstall again.\n`
      )
      return false
    } else if (config) {
      let changed = false

      if (Array.isArray(config.plugins)) {
        const beforeCount = config.plugins.length
        // Remove only Agent Teams' own entry, including the exact entry
        // recorded at install time (which may point at a different
        // checkout folder than this uninstall is running from).
        // Unrelated entries stay, even ones with similar words.
        config.plugins = config.plugins.filter((entry) => !isRemovablePluginEntry(entry, manifest))
        if (config.plugins.length !== beforeCount) changed = true
      }

      // Undo the depth setting only when the installer added it and it
      // still holds exactly the value the installer set. Restore any
      // prior user value recorded at install time; otherwise remove the
      // setting the installer added. A value the user set or changed
      // afterwards is their own setting and stays.
      const depth = config.experimental?.subagent_depth
      if (depth !== undefined) {
        if (manifest?.installerSetSubagentDepth === true && depth === SUBAGENT_DEPTH) {
          const priorDepth = manifest.previousSubagentDepth
          if (priorDepth !== null && priorDepth !== undefined) {
            config.experimental.subagent_depth = priorDepth
            changed = true
            console.log(
              `  ${c.green}✓${c.reset} Restored experimental.subagent_depth to your previous value (${priorDepth})`
            )
          } else {
            delete config.experimental.subagent_depth
            if (Object.keys(config.experimental).length === 0) delete config.experimental
            changed = true
            console.log(`  ${c.green}✓${c.reset} Removed experimental.subagent_depth (added by the Agent Teams installer)`)
          }
        } else {
          console.log(
            `  ${c.dim}Left experimental.subagent_depth (${depth}) in place: it was not recorded as added by the Agent Teams installer, or its value was changed.${c.reset}`
          )
        }
      }

      if (changed) {
        const backupPath = writeConfig(configPath, config)
        if (backupPath) {
          console.log(`  ${c.dim}Backed up your previous settings to ${backupPath}${c.reset}`)
        }
        console.log(`  ${c.green}✓${c.reset} Removed Agent Teams from opencode.json`)
      } else {
        console.log(`  ${c.dim}No Agent Teams entry found in opencode.json; settings left unchanged.${c.reset}`)
      }
    }
  }

  let filesRemoved = 0
  if (fs.existsSync(agentsTargetDir)) {
    let filesToDelete = []
    if (Array.isArray(manifest?.files)) filesToDelete = manifest.files
    if (filesToDelete.length === 0) {
      filesToDelete = getShippedAgents().map((a) => a.name)
    }

    for (const file of filesToDelete) {
      // Only plain file names from our own manifest, never paths that
      // could point outside the agents folder.
      if (typeof file !== "string" || file === "." || file === ".." || path.basename(file) !== file) continue
      const targetFile = path.resolve(agentsTargetDir, file)
      if (fs.existsSync(targetFile)) {
        try {
          fs.unlinkSync(targetFile)
          filesRemoved++
        } catch {}
      }
    }

    if (fs.existsSync(manifestPath)) {
      try {
        fs.unlinkSync(manifestPath)
      } catch {}
    }

    try {
      const remaining = fs.readdirSync(agentsTargetDir)
      if (remaining.length === 0) fs.rmdirSync(agentsTargetDir)
    } catch {}

    console.log(`  ${c.green}✓${c.reset} Removed ${filesRemoved} agent markdown files from ${agentsTargetDir}`)
  }

  console.log(`\n${c.green}${c.bold}✓ Uninstall complete!${c.reset} Agent-Teams cleanly removed.\n`)
  return true
}

function pluginSourceText(stat) {
  if (!stat.isPluginRegistered) return "not registered"
  if (stat.pluginKind === "local") {
    return `local folder on this computer (dev install, not the npm package): ${stat.pluginRef}`
  }
  return `published npm package: ${stat.pluginRef}`
}

function printStatus() {
  const globalStat = getStatus(true)
  const localStat = getStatus(false)

  console.log(`\n${c.bold}${c.cyan}Agent-Teams v2 Status Report (CLI v${cliVersion})${c.reset}\n`)
  console.log(`${c.bold}Global Configuration (~/.config/opencode):${c.reset}`)
  console.log(`  Status:            ${globalStat.isInstalled ? c.green + "Installed (Active)" + c.reset : c.dim + "Not Installed" + c.reset}`)
  if (globalStat.isInstalled) {
    console.log(`  Installed Version: ${c.cyan}v${globalStat.installedVersion || cliVersion}${c.reset}`)
  }
  console.log(`  Config Path:       ${globalStat.configPath}`)
  console.log(`  Subagent Depth:    ${globalStat.subagentDepth ?? "not set"}`)
  console.log(`  Plugin Linked:     ${globalStat.isPluginRegistered ? c.green + "Yes" + c.reset : "No"}`)
  console.log(`  Plugin Source:     ${pluginSourceText(globalStat)}`)
  if (globalStat.configError) {
    console.log(`  ${c.yellow}⚠ Settings file could not be read (${globalStat.configError}). Nothing was changed.${c.reset}`)
  }
  console.log(`  Agents Count:      ${globalStat.agentCount} agents in ${globalStat.agentsDir}`)

  console.log(`\n${c.bold}Local Directory Configuration (.opencode):${c.reset}`)
  console.log(`  Status:            ${localStat.isInstalled ? c.green + "Installed (Local Active)" + c.reset : c.dim + "Not Installed" + c.reset}`)
  if (localStat.isInstalled) {
    console.log(`  Installed Version: ${c.cyan}v${localStat.installedVersion || cliVersion}${c.reset}`)
  }
  console.log(`  Config Path:       ${localStat.configPath}`)
  console.log(`  Plugin Linked:     ${localStat.isPluginRegistered ? c.green + "Yes" + c.reset : "No"}`)
  console.log(`  Plugin Source:     ${pluginSourceText(localStat)}`)
  if (localStat.configError) {
    console.log(`  ${c.yellow}⚠ Settings file could not be read (${localStat.configError}). Nothing was changed.${c.reset}`)
  }
  console.log(`  Agents Count:      ${localStat.agentCount} agents\n`)
}

async function runInteractiveMenu() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })

  while (true) {
    const stat = getStatus(true)
    const installedVer = stat.installedVersion ? `v${stat.installedVersion}` : `v${cliVersion}`
    const statusDetails = stat.isInstalled
      ? `(${c.cyan}${installedVer}${c.reset}, Agents: ${stat.agentCount}, Depth: ${stat.subagentDepth})`
      : ""

    console.log(`
${c.bold}${c.cyan}┌────────────────────────────────────────────────────────┐${c.reset}
${c.bold}${c.cyan}│          Agent-Teams v2 Setup & Management             │${c.reset}
${c.bold}${c.cyan}└────────────────────────────────────────────────────────┘${c.reset}
  ${c.dim}CLI Package:${c.reset}   @mdsohail99/opencode-agent-teams@${cliVersion}
  ${c.dim}Global Config:${c.reset} ${stat.targetDir}
  ${c.dim}Status:${c.reset}        ${stat.isInstalled ? c.green + "● Installed & Active" + c.reset : c.yellow + "○ Not Installed" + c.reset} ${statusDetails}

  ${c.cyan}1${c.reset}  Install / Update Agent-Teams ${c.green}(Global - Recommended)${c.reset}
  ${c.cyan}2${c.reset}  Install to Current Project Only ${c.dim}(Local)${c.reset}
  ${c.cyan}3${c.reset}  Inspect Status & Registered Agents
  ${c.cyan}4${c.reset}  Uninstall Agent-Teams
  ${c.cyan}5${c.reset}  Exit
`)

    const choice = (await rl.question(`  ${c.bold}Choose option [1-5]:${c.reset} `)).trim()

    if (choice === "1") {
      await doInstall(true)
    } else if (choice === "2") {
      await doInstall(false)
    } else if (choice === "3") {
      printStatus()
    } else if (choice === "4") {
      await doUninstall(true)
    } else if (choice === "5" || choice.toLowerCase() === "q" || choice.toLowerCase() === "exit") {
      console.log(`\n${c.dim}Goodbye!${c.reset}\n`)
      break
    } else {
      console.log(`\n${c.red}Invalid choice. Please select 1-5.${c.reset}`)
    }

    await rl.question(`\n${c.dim}Press Enter to return to menu...${c.reset}`)
  }

  rl.close()
}

// -------------------------------------------------------------
// CLI EXECUTION DISPATCHER
// -------------------------------------------------------------
const isUninstallCommand =
  binName.includes("uninstall") ||
  args.includes("uninstall") ||
  args.includes("--uninstall") ||
  args.includes("-u")

const isLocal = args.includes("--local") || args.includes("-l")
const isGlobal = !isLocal
const isHelp = args.includes("--help") || args.includes("-h")
const isStatus = args.includes("status") || args.includes("--status")
const isMenu = args.includes("menu") || args.includes("--menu")
const isInstallExplicit = args.includes("install") || args.includes("--install")

if (isHelp) {
  console.log(`
Agent-Teams v2 CLI for OpenCode

Usage:
  npx @mdsohail99/opencode-agent-teams                     Launch interactive menu (default)
  npx @mdsohail99/opencode-agent-teams menu                Launch interactive menu explicitly
  npx @mdsohail99/opencode-agent-teams install [options]   Install Agent-Teams plugin and agents
  npx @mdsohail99/opencode-agent-teams uninstall [options] Uninstall Agent-Teams cleanly
  npx @mdsohail99/opencode-agent-teams status              Inspect current status

Options:
  -l, --local      Target current project directory only instead of global OpenCode (~/.config/opencode)
  -u, --uninstall  Uninstall Agent-Teams and remove associated agents
  -h, --help       Show this help message
`)
  process.exit(0)
}

if (isStatus) {
  printStatus()
  process.exit(0)
}

if (isMenu) {
  await runInteractiveMenu()
  process.exit(0)
}

if (isUninstallCommand) {
  const ok = await doUninstall(isGlobal)
  process.exit(ok ? 0 : 1)
}

if (isInstallExplicit) {
  const ok = await doInstall(isGlobal)
  process.exit(ok ? 0 : 1)
}

// If invoked without arguments:
// In an interactive TTY -> launch interactive menu!
// In a non-interactive/scripted environment -> default to install
if (process.stdin.isTTY && args.length === 0) {
  await runInteractiveMenu()
} else {
  const ok = await doInstall(isGlobal)
  if (!ok) process.exit(1)
}

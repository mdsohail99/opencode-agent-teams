import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { Harness } from "./harness.js"

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const cliPath = path.join(rootDir, "bin", "cli.js")

interface CliResult {
  code: number
  output: string
}

function runCli(args: string[], configDir: string, cwd: string): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [cliPath, ...args],
      {
        cwd,
        timeout: 60_000,
        env: { ...process.env, OPENCODE_CONFIG_DIR: configDir, HOME: cwd, NO_COLOR: "1" },
      },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as NodeJS.ErrnoException).code === "number"
            ? ((error as unknown as { code: number }).code as number)
            : error
              ? 1
              : 0
        resolve({ code, output: `${stdout}\n${stderr}` })
      },
    )
  })
}

async function makeTempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "agent-teams-cli-"))
}

async function listAgentFiles(configDir: string): Promise<string[]> {
  try {
    return (await fs.readdir(path.join(configDir, "agents"))).filter((f) => f.endsWith(".md"))
  } catch {
    return []
  }
}

export function registerCliTests(t: Harness): void {
  t.test("cli", "install, status, and uninstall work in a throwaway settings folder", async () => {
    const tmp = await makeTempDir()
    const configDir = path.join(tmp, "config")
    try {
      const install = await runCli(["install"], configDir, tmp)
      assert.equal(install.code, 0, `install should exit 0:\n${install.output}`)
      const installed = await listAgentFiles(configDir)
      assert.equal(installed.length, 74, `install should copy 74 agents, got ${installed.length}`)
      const config = JSON.parse(await fs.readFile(path.join(configDir, "opencode.json"), "utf-8"))
      assert.equal(config.experimental?.subagent_depth, 2, "install sets subagent depth 2")
      assert.ok(
        Array.isArray(config.plugins) && config.plugins.length >= 1,
        "install registers the plugin",
      )

      const status = await runCli(["status"], configDir, tmp)
      assert.equal(status.code, 0, `status should exit 0:\n${status.output}`)
      assert.match(status.output, /Installed/, "status should report installed")

      const uninstall = await runCli(["uninstall"], configDir, tmp)
      assert.equal(uninstall.code, 0, `uninstall should exit 0:\n${uninstall.output}`)
      assert.equal((await listAgentFiles(configDir)).length, 0, "uninstall removes agent files")
      const after = JSON.parse(await fs.readFile(path.join(configDir, "opencode.json"), "utf-8"))
      const remaining: unknown[] = Array.isArray(after.plugins) ? after.plugins : []
      assert.ok(
        !remaining.some((p) => typeof p === "string" && p.includes("opencode-agent-teams")),
        `uninstall removes our plugin entry, left: ${JSON.stringify(remaining)}`,
      )
    } finally {
      await fs.rm(tmp, { recursive: true, force: true })
    }
  })

  t.test("cli", "broken settings file stops install and is left unchanged", async () => {
    const tmp = await makeTempDir()
    const configDir = path.join(tmp, "config")
    try {
      await fs.mkdir(configDir, { recursive: true })
      const broken = '{\n  // a comment plain JSON cannot hold\n  "model": "keep/me",\n}\n'
      await fs.writeFile(path.join(configDir, "opencode.json"), broken)
      const install = await runCli(["install"], configDir, tmp)
      const after = await fs.readFile(path.join(configDir, "opencode.json"), "utf-8")
      assert.equal(after, broken, "the user's settings file must not be replaced or rewritten")
      assert.equal(
        (await listAgentFiles(configDir)).length,
        0,
        "install must stop before copying agents when the settings file cannot be read",
      )
      assert.notEqual(
        install.code,
        0,
        `install on a broken settings file must exit non-zero:\n${install.output}`,
      )
      assert.match(
        install.output,
        /could not|error|broken|nothing was changed/i,
        `install must plainly report the problem:\n${install.output}`,
      )
    } finally {
      await fs.rm(tmp, { recursive: true, force: true })
    }
  })

  t.test("cli", "unrelated plugin entry containing 'orchestration' survives uninstall", async () => {
    const tmp = await makeTempDir()
    const configDir = path.join(tmp, "config")
    try {
      await fs.mkdir(configDir, { recursive: true })
      await fs.writeFile(
        path.join(configDir, "opencode.json"),
        JSON.stringify(
          {
            plugins: ["someone-elses-orchestration-plugin", "@mdsohail99/opencode-agent-teams"],
            experimental: { subagent_depth: 2 },
          },
          null,
          2,
        ),
      )
      const uninstall = await runCli(["uninstall"], configDir, tmp)
      assert.equal(uninstall.code, 0, `uninstall should exit 0:\n${uninstall.output}`)
      const after = JSON.parse(await fs.readFile(path.join(configDir, "opencode.json"), "utf-8"))
      assert.deepEqual(
        after.plugins,
        ["someone-elses-orchestration-plugin"],
        "only Agent Teams' own plugin entry may be removed",
      )
    } finally {
      await fs.rm(tmp, { recursive: true, force: true })
    }
  })

  t.test("cli", "user depth 3 is preserved through install and uninstall", async () => {
    const tmp = await makeTempDir()
    const configDir = path.join(tmp, "config")
    try {
      await fs.mkdir(configDir, { recursive: true })
      await fs.writeFile(
        path.join(configDir, "opencode.json"),
        JSON.stringify({ experimental: { subagent_depth: 3 } }, null, 2),
      )
      const install = await runCli(["install"], configDir, tmp)
      assert.equal(install.code, 0, `install should exit 0:\n${install.output}`)
      let config = JSON.parse(await fs.readFile(path.join(configDir, "opencode.json"), "utf-8"))
      assert.equal(config.experimental?.subagent_depth, 3, "install must not lower a user depth of 3")
      const uninstall = await runCli(["uninstall"], configDir, tmp)
      assert.equal(uninstall.code, 0, `uninstall should exit 0:\n${uninstall.output}`)
      config = JSON.parse(await fs.readFile(path.join(configDir, "opencode.json"), "utf-8"))
      assert.equal(config.experimental?.subagent_depth, 3, "uninstall must keep the user's depth of 3")
    } finally {
      await fs.rm(tmp, { recursive: true, force: true })
    }
  })

  t.test("cli", "unreadable settings file stops uninstall before deleting agents", async () => {
    const tmp = await makeTempDir()
    const configDir = path.join(tmp, "config")
    try {
      const install = await runCli(["install"], configDir, tmp)
      assert.equal(install.code, 0, `install should exit 0:\n${install.output}`)
      assert.equal((await listAgentFiles(configDir)).length, 74, "install copies 74 agents")
      const manifestPath = path.join(configDir, "agents", ".agent-teams-manifest.json")
      const manifestBefore = await fs.readFile(manifestPath, "utf-8")
      // The settings file becomes unreadable after install (broken JSON).
      const broken = '{\n  "plugins": ["/some/checkout",\n}\n'
      await fs.writeFile(path.join(configDir, "opencode.json"), broken)
      const uninstall = await runCli(["uninstall"], configDir, tmp)
      assert.notEqual(
        uninstall.code,
        0,
        `uninstall on an unreadable settings file must exit non-zero:\n${uninstall.output}`,
      )
      assert.match(
        uninstall.output,
        /could not be read|nothing was removed|stopped/i,
        `uninstall must plainly report it stopped:\n${uninstall.output}`,
      )
      assert.equal(
        (await listAgentFiles(configDir)).length,
        74,
        "uninstall must stop before deleting any agent files",
      )
      assert.equal(
        await fs.readFile(manifestPath, "utf-8"),
        manifestBefore,
        "the install record (manifest) must be left intact",
      )
      assert.equal(
        await fs.readFile(path.join(configDir, "opencode.json"), "utf-8"),
        broken,
        "the unreadable settings file must be left unchanged",
      )
    } finally {
      await fs.rm(tmp, { recursive: true, force: true })
    }
  })

  t.test("cli", "uninstall from a different checkout removes the recorded plugin entry", async () => {
    const tmp = await makeTempDir()
    const configDir = path.join(tmp, "config")
    try {
      const install = await runCli(["install"], configDir, tmp)
      assert.equal(install.code, 0, `install should exit 0:\n${install.output}`)
      // Simulate an install done earlier from a different local checkout:
      // the recorded entry points at a folder that is not this checkout,
      // so only the manifest record can identify it as ours.
      const oldCheckoutRef = path.join(tmp, "checkout-a", "opencode-agent-teams")
      const unrelated = "someone-elses-orchestration-plugin"
      const configPath = path.join(configDir, "opencode.json")
      const config = JSON.parse(await fs.readFile(configPath, "utf-8"))
      config.plugins = [oldCheckoutRef, unrelated]
      await fs.writeFile(configPath, JSON.stringify(config, null, 2))
      const manifestPath = path.join(configDir, "agents", ".agent-teams-manifest.json")
      const manifest = JSON.parse(await fs.readFile(manifestPath, "utf-8"))
      manifest.pluginRef = oldCheckoutRef
      await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2))

      const uninstall = await runCli(["uninstall"], configDir, tmp)
      assert.equal(uninstall.code, 0, `uninstall should exit 0:\n${uninstall.output}`)
      const after = JSON.parse(await fs.readFile(configPath, "utf-8"))
      assert.deepEqual(
        after.plugins,
        [unrelated],
        "the recorded entry from the other checkout must be removed, the unrelated entry must survive",
      )
      assert.equal((await listAgentFiles(configDir)).length, 0, "uninstall removes agent files")
    } finally {
      await fs.rm(tmp, { recursive: true, force: true })
    }
  })

  t.test("cli", "re-install from a different checkout removes the old recorded entry", async () => {
    const tmp = await makeTempDir()
    const configDir = path.join(tmp, "config")
    try {
      const install = await runCli(["install"], configDir, tmp)
      assert.equal(install.code, 0, `install should exit 0:\n${install.output}`)
      // Simulate the previous install having come from a different checkout.
      const oldCheckoutRef = path.join(tmp, "checkout-a", "opencode-agent-teams")
      const unrelated = "someone-elses-orchestration-plugin"
      const configPath = path.join(configDir, "opencode.json")
      const config = JSON.parse(await fs.readFile(configPath, "utf-8"))
      config.plugins = [oldCheckoutRef, unrelated]
      await fs.writeFile(configPath, JSON.stringify(config, null, 2))
      const manifestPath = path.join(configDir, "agents", ".agent-teams-manifest.json")
      const manifest = JSON.parse(await fs.readFile(manifestPath, "utf-8"))
      manifest.pluginRef = oldCheckoutRef
      await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2))

      const reinstall = await runCli(["install"], configDir, tmp)
      assert.equal(reinstall.code, 0, `re-install should exit 0:\n${reinstall.output}`)
      const after = JSON.parse(await fs.readFile(configPath, "utf-8"))
      assert.ok(Array.isArray(after.plugins), "plugins must stay a list")
      assert.ok(
        !after.plugins.includes(oldCheckoutRef),
        `the old checkout entry must be removed, left: ${JSON.stringify(after.plugins)}`,
      )
      assert.ok(after.plugins.includes(unrelated), "the unrelated entry must survive re-install")
      const ours = after.plugins.filter((p: unknown) => p !== unrelated)
      assert.equal(
        ours.length,
        1,
        `exactly one current Agent Teams entry must remain, left: ${JSON.stringify(after.plugins)}`,
      )
      const manifestAfter = JSON.parse(await fs.readFile(manifestPath, "utf-8"))
      assert.equal(
        manifestAfter.pluginRef,
        ours[0],
        "the manifest must record the current checkout entry, not the old one",
      )
    } finally {
      await fs.rm(tmp, { recursive: true, force: true })
    }
  })

  t.test("cli", "user depth 1 is raised for install and restored on uninstall", async () => {
    const tmp = await makeTempDir()
    const configDir = path.join(tmp, "config")
    try {
      await fs.mkdir(configDir, { recursive: true })
      await fs.writeFile(
        path.join(configDir, "opencode.json"),
        JSON.stringify({ experimental: { subagent_depth: 1 } }, null, 2),
      )
      const install = await runCli(["install"], configDir, tmp)
      assert.equal(install.code, 0, `install should exit 0:\n${install.output}`)
      let config = JSON.parse(await fs.readFile(path.join(configDir, "opencode.json"), "utf-8"))
      assert.equal(config.experimental?.subagent_depth, 2, "install raises depth below 2 to 2")
      const uninstall = await runCli(["uninstall"], configDir, tmp)
      assert.equal(uninstall.code, 0, `uninstall should exit 0:\n${uninstall.output}`)
      config = JSON.parse(await fs.readFile(path.join(configDir, "opencode.json"), "utf-8"))
      assert.equal(
        config.experimental?.subagent_depth,
        1,
        "uninstall must restore the user's original depth of 1, not delete it",
      )
    } finally {
      await fs.rm(tmp, { recursive: true, force: true })
    }
  })
}

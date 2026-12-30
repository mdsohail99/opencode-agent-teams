import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { AGENT_NAMES } from "../src/agents/names.js"
import type { Harness } from "./harness.js"

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

interface AgentFile {
  slug: string
  file: string
  kind: "orchestrators" | "specialists"
  frontmatter: string | null
  displayName: string | null
  permissionRefs: string[]
  denyAll: boolean
}

async function loadAgents(kind: AgentFile["kind"]): Promise<AgentFile[]> {
  const dir = path.join(rootDir, "agents", kind)
  const files = (await fs.readdir(dir)).filter((f) => f.endsWith(".md")).sort()
  const agents: AgentFile[] = []
  for (const file of files) {
    const text = await fs.readFile(path.join(dir, file), "utf-8")
    const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
    const frontmatter = match ? match[1] : null
    let displayName: string | null = null
    const permissionRefs: string[] = []
    let denyAll = false
    if (frontmatter) {
      denyAll = /^ {4}["']\*["']:\s*deny\s*$/m.test(frontmatter)
      const nameMatch = frontmatter.match(/^name:\s*(.+?)\s*$/m)
      if (nameMatch) displayName = nameMatch[1].replace(/^["']|["']$/g, "")
      for (const m of frontmatter.matchAll(/^ {4}([^:\s][^:]*):\s*allow\s*$/gm)) {
        const ref = m[1].trim().replace(/^["']|["']$/g, "")
        if (ref !== "*") permissionRefs.push(ref)
      }
    }
    agents.push({ slug: file.replace(/\.md$/, ""), file, kind, frontmatter, displayName, permissionRefs, denyAll })
  }
  return agents
}

export function registerAgentTests(t: Harness): void {
  t.test("agents", "agent counts are 74 total, 7 orchestrators, 67 specialists", async () => {
    const orchestrators = await loadAgents("orchestrators")
    const specialists = await loadAgents("specialists")
    assert.equal(orchestrators.length, 7, "orchestrator count")
    assert.equal(specialists.length, 67, "specialist count")
    assert.equal(orchestrators.length + specialists.length, 74, "total agent count")
  })

  t.test("agents", "no duplicate agent slugs or display names", async () => {
    const all = [...(await loadAgents("orchestrators")), ...(await loadAgents("specialists"))]
    const slugs = all.map((a) => a.slug)
    assert.equal(new Set(slugs).size, slugs.length, `duplicate slugs in: ${slugs.join(", ")}`)
    const names = all.map((a) => a.displayName).filter((n): n is string => n !== null)
    assert.equal(new Set(names).size, names.length, `duplicate display names in: ${names.join(", ")}`)
  })

  t.test("agents", "every agent file has frontmatter with a name", async () => {
    const all = [...(await loadAgents("orchestrators")), ...(await loadAgents("specialists"))]
    for (const agent of all) {
      assert.ok(agent.frontmatter, `${agent.kind}/${agent.file} is missing frontmatter`)
      assert.ok(agent.displayName, `${agent.kind}/${agent.file} frontmatter is missing a name`)
    }
  })

  t.test("agents", "every permission reference points to an existing agent", async () => {
    const orchestrators = await loadAgents("orchestrators")
    const specialists = await loadAgents("specialists")
    const known = new Set([...orchestrators, ...specialists].map((a) => a.displayName))
    for (const lead of orchestrators) {
      for (const ref of lead.permissionRefs) {
        assert.ok(known.has(ref), `${lead.file} allows "${ref}", but no such agent file exists`)
      }
    }
  })

  t.test("agents", "every specialist is reachable from at least one department lead", async () => {
    const orchestrators = await loadAgents("orchestrators")
    const specialists = await loadAgents("specialists")
    const reachable = new Set<string>()
    for (const lead of orchestrators) {
      if (lead.slug === "agent-teams") continue // root delegates to leads, not straight to specialists
      for (const ref of lead.permissionRefs) reachable.add(ref)
    }
    const unreachable = specialists.map((s) => s.displayName).filter((name) => !reachable.has(name as string))
    assert.deepEqual(unreachable, [], `unreachable specialists: ${unreachable.join(", ")}`)
  })

  t.test("agents", "AGENT_NAMES exactly matches every agent frontmatter name, no extra or missing keys", async () => {
    const all = [...(await loadAgents("orchestrators")), ...(await loadAgents("specialists"))]
    assert.equal(all.length, 74, "74 agent files")
    const names = all.map((a) => a.displayName)
    assert.ok(names.every((n) => n && n.length > 0), "every agent has a display name")
    assert.equal(new Set(names).size, names.length, "display names must be unique")
    const fileSlugs = all.map((a) => a.slug).sort()
    const mapKeys = Object.keys(AGENT_NAMES).sort()
    assert.deepEqual(mapKeys, fileSlugs, "name map keys must be exactly the agent file slugs")
    for (const agent of all) {
      assert.equal(
        AGENT_NAMES[agent.slug],
        agent.displayName,
        `${agent.kind}/${agent.file}: map name must exactly equal frontmatter name`,
      )
    }
  })

  t.test("agents", "root agent-teams allows exactly the 6 leads plus all 67 specialists", async () => {
    const orchestrators = await loadAgents("orchestrators")
    const specialists = await loadAgents("specialists")
    const root = orchestrators.find((a) => a.slug === "agent-teams")
    assert.ok(root, "root agent-teams orchestrator must exist")
    const leads = orchestrators.filter((a) => a.slug !== "agent-teams")
    assert.equal(leads.length, 6, "exactly 6 department leads")
    assert.equal(specialists.length, 67, "exactly 67 specialists")
    const expected = [...leads, ...specialists].map((a) => a.displayName as string).sort()
    assert.deepEqual(
      [...root.permissionRefs].sort(),
      expected,
      "root must allow exactly the 6 leads + 67 specialists, no more, no less",
    )
    assert.equal(root.permissionRefs.length, 73, "root allow count must be 73")
  })

  t.test("agents", "all 7 orchestrators deny all by default, with no self or peer-lead allows", async () => {
    const orchestrators = await loadAgents("orchestrators")
    assert.equal(orchestrators.length, 7, "exactly 7 orchestrators")
    const leadNames = new Set(
      orchestrators.filter((a) => a.slug !== "agent-teams").map((a) => a.displayName),
    )
    for (const lead of orchestrators) {
      assert.ok(lead.denyAll, `${lead.file} must contain '*': deny`)
      assert.ok(
        !lead.permissionRefs.includes(lead.displayName as string),
        `${lead.file} must not allow itself`,
      )
      if (lead.slug === "agent-teams") continue // root legitimately allows the 6 leads
      for (const ref of lead.permissionRefs) {
        assert.ok(!leadNames.has(ref), `${lead.file} must not allow peer lead "${ref}"`)
      }
    }
  })

  t.test("agents", "all 74 agents deny opencode_api (OpenCode 2.7 script API escape)", async () => {
    const all = [...(await loadAgents("orchestrators")), ...(await loadAgents("specialists"))]
    for (const a of all) {
      assert.ok(
        /^ {2}opencode_api:\s*deny\s*$/m.test(a.frontmatter ?? ""),
        `${a.file} must deny opencode_api`,
      )
    }
  })

  t.test("agents", "all 67 specialists deny subagents (no general bypass)", async () => {
    const specialists = await loadAgents("specialists")
    for (const a of specialists) {
      assert.ok(a.denyAll, `${a.file} must deny subagents`)
      assert.equal(a.permissionRefs.length, 0, `${a.file} must not allow any subagent`)
    }
  })
}

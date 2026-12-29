import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { WorktreeManager } from "../src/worktree/manager.js"
import { globalTracker } from "../src/state/tracker.js"
import { createBroadcastTool } from "../src/tools/broadcast.js"
import { createDelegateTool } from "../src/tools/delegate.js"
import { createStatusTool } from "../src/tools/status.js"
import { createTerminateTool } from "../src/tools/terminate.js"
import type { Harness } from "./harness.js"

let counter = 0
function uniqueParent(label: string): string {
  counter++
  return `sess_parent_${label}_${Date.now()}_${counter}`
}

function registerMember(parent: string, teamName: string, agentType: string): string {
  const sessionId = `sess_${teamName.toLowerCase()}_${Date.now()}_${counter++}`
  globalTracker.register({
    id: `task_${sessionId}`,
    teamName,
    agentType,
    sessionId,
    parentSessionId: parent,
    status: "running",
    prompt: "test task",
    createdAt: Date.now(),
  })
  return sessionId
}

const exec = promisify(execFile)

interface DelegateFake {
  createCalls: Record<string, unknown>[]
  tool: ReturnType<typeof createDelegateTool>
}

function delegateFake(overrides: {
  prompt?: (input: any) => Promise<any>
  wait?: (input: any) => Promise<any>
  context?: (input: any) => Promise<any>
}): DelegateFake {
  const createCalls: Record<string, unknown>[] = []
  const ctx = {
    session: {
      create: async (input: Record<string, unknown>) => {
        createCalls.push(input)
        return { id: `sess_child_${Date.now()}_${counter++}` }
      },
      prompt: overrides.prompt ?? (async () => ({ text: "delegate ok" })),
      ...(overrides.wait ? { wait: overrides.wait } : {}),
      context:
        overrides.context ??
        (async () => [{ type: "assistant", content: [{ type: "text", text: "delegate ok" }] }]),
    },
  } as any
  return { createCalls, tool: createDelegateTool(ctx) }
}

async function runDelegate(
  fake: DelegateFake,
  parent: string,
  agentType = "backend-architect",
): Promise<{ content: string }> {
  return fake.tool.execute(
    { team_name: "Backend", agent_type: agentType, prompt: "do the task", worktree: false },
    { sessionID: parent },
  )
}

export function registerToolTests(t: Harness): void {
  t.test("tools", "all four team tools are direct tools (options.codemode === false)", async () => {
    const ctx = { session: {} } as any
    const tools = [
      createDelegateTool(ctx),
      createStatusTool(ctx),
      createBroadcastTool(ctx),
      createTerminateTool(ctx),
    ]
    assert.deepEqual(
      tools.map((tool) => tool.id).sort(),
      ["team_broadcast", "team_delegate", "team_status", "team_terminate"],
      "all four team tools must be present",
    )
    for (const tool of tools) {
      assert.equal(
        (tool as any).options?.codemode,
        false,
        `${tool.id} must set options.codemode === false so it is a direct tool, not Code-Mode-only`,
      )
    }
  })

  t.test("tools", "tracker tree lists registered teammates", async () => {
    const parent = uniqueParent("tracker")
    registerMember(parent, "Backend", "backend-architect")
    registerMember(parent, "Frontend", "frontend-developer")
    const tree = globalTracker.formatTree(parent)
    assert.ok(tree.includes("backend-architect"), "tree should contain the backend member")
    assert.ok(tree.includes("frontend-developer"), "tree should contain the frontend member")
  })

  t.test("tools", "broadcast sends a text field, not a prompt field", async () => {
    const parent = uniqueParent("broadcast-shape")
    registerMember(parent, "Backend", "backend-architect")
    const calls: Record<string, unknown>[] = []
    const ctx = {
      session: {
        prompt: async (input: Record<string, unknown>) => {
          calls.push(input)
        },
      },
    } as any
    const tool = createBroadcastTool(ctx)
    await tool.execute({ message: "use JWT auth" }, { sessionID: parent })
    assert.equal(calls.length, 1, "one running teammate should be prompted once")
    assert.equal(typeof calls[0].text, "string", "broadcast must send the message in a text field")
    assert.ok(String(calls[0].text).includes("use JWT auth"), "text should carry the message")
    assert.ok(!("prompt" in calls[0]), "broadcast must not use the old prompt field")
  })

  t.test("tools", "broadcast reports failures with the correct team names", async () => {
    const parent = uniqueParent("broadcast-failure")
    registerMember(parent, "Backend", "backend-architect")
    const failingSession = registerMember(parent, "Frontend", "frontend-developer")
    registerMember(parent, "Security", "security-architect")
    const ctx = {
      session: {
        prompt: async (input: { sessionID: string }) => {
          if (input.sessionID === failingSession) throw new Error("session gone")
        },
      },
    } as any
    const tool = createBroadcastTool(ctx)
    const res = await tool.execute({ message: "steering update" }, { sessionID: parent })
    assert.match(res.content, /2 teammate/, "two teammates were reached")
    assert.ok(res.content.includes("Backend"), "Backend should be named as notified")
    assert.ok(res.content.includes("Security"), "Security should be named as notified")
    assert.match(
      res.content,
      /Frontend[^\n]*(fail|not delivered|undelivered|error)|(fail|not delivered|undelivered|error)[^\n]*Frontend/i,
      `Frontend must be reported as failed, got: ${res.content}`,
    )
  })

  t.test("tools", "status honours the team_name filter", async () => {
    const parent = uniqueParent("status-filter")
    registerMember(parent, "Backend", "backend-architect")
    registerMember(parent, "Frontend", "frontend-developer")
    const tool = createStatusTool({ session: {} } as any)
    const res = await tool.execute({ team_name: "Backend" }, { sessionID: parent })
    assert.ok(res.content.includes("backend-architect"), "filtered status shows the Backend member")
    assert.ok(
      !res.content.includes("frontend-developer"),
      `filtered status must not show Frontend members, got:\n${res.content}`,
    )
  })

  t.test("tools", "delegate maps slug backend-architect to display name 'Backend Architect'", async () => {
    const parent = uniqueParent("delegate-mapping")
    const createCalls: Record<string, unknown>[] = []
    const ctx = {
      session: {
        create: async (input: Record<string, unknown>) => {
          createCalls.push(input)
          return { id: `sess_child_${Date.now()}` }
        },
        prompt: async () => ({ text: "delegate ok" }),
        context: async () => [
          { type: "assistant", content: [{ type: "text", text: "delegate ok" }] },
        ],
      },
    } as any
    const tool = createDelegateTool(ctx)
    const res = await tool.execute(
      { team_name: "Backend", agent_type: "backend-architect", prompt: "Reply: delegate ok", worktree: false },
      { sessionID: parent },
    )
    assert.equal(createCalls.length, 1, "delegate should create one child session")
    assert.equal(
      createCalls[0].agent,
      "Backend Architect",
      "OpenCode lists agents by display name, so session create must use the exact display name",
    )
    assert.ok(res.content.includes("delegate ok"), `real reply should come back, got: ${res.content}`)
  })

  t.test("tools", "delegate with an unknown agent attempts create with raw name and fails plainly, never 'Completed'", async () => {
    const parent = uniqueParent("delegate-unknown")
    // Agreed contract: curated map first, otherwise pass the raw name to
    // OpenCode and let it decide. Mirrors the real failure: session is
    // created but the agent does not exist, so no reply ever arrives.
    const fake = delegateFake({
      prompt: async () => ({}),
      context: async () => [],
    })
    const res = await runDelegate(fake, parent, "no-such-agent-xyz")
    assert.equal(fake.createCalls.length, 1, "unknown agent must still attempt session create")
    assert.equal(
      fake.createCalls[0].agent,
      "no-such-agent-xyz",
      "raw input must pass through unchanged for OpenCode to decide",
    )
    assert.ok(!/\[Teammate Completed\]/.test(res.content), `must not claim completion, got: ${res.content}`)
    assert.match(res.content, /\[Teammate Failed\]/, `must report failure plainly, got: ${res.content}`)
    const members = globalTracker.list(parent)
    assert.ok(
      members.every((m) => m.status !== "completed"),
      "tracker must not record the failed teammate as completed",
    )
  })

  t.test("tools", "terminate stops all running teammates", async () => {
    const parent = uniqueParent("terminate")
    registerMember(parent, "Backend", "backend-architect")
    registerMember(parent, "Frontend", "frontend-developer")
    const interrupted: string[] = []
    const ctx = {
      session: {
        interrupt: async (input: { sessionID: string }) => {
          interrupted.push(input.sessionID)
        },
        prompt: async () => {},
      },
    } as any
    const tool = createTerminateTool(ctx)
    const res = await tool.execute({ target: "all" }, { sessionID: parent })
    assert.match(res.content, /2/, "both running teammates should be terminated")
    assert.equal(interrupted.length, 2, "both sessions should be interrupted")
  })

  t.test("tools", "broadcast counts resolved outcome-failed prompts as failed, not delivered", async () => {
    const parent = uniqueParent("broadcast-resolved-failure")
    registerMember(parent, "Backend", "backend-architect")
    const failingSession = registerMember(parent, "Frontend", "frontend-developer")
    const ctx = {
      session: {
        prompt: async (input: { sessionID: string }) => {
          if (input.sessionID === failingSession) {
            return { outcome: "failed", error: "agent not found" }
          }
          return { outcome: "succeeded" }
        },
      },
    } as any
    const tool = createBroadcastTool(ctx)
    const res = await tool.execute({ message: "steering update" }, { sessionID: parent })
    assert.match(res.content, /1 teammate/, `only one teammate was reached, got: ${res.content}`)
    assert.match(
      res.content,
      /Frontend[^\n]*(fail|not delivered|undelivered|error)|(fail|not delivered|undelivered|error)[^\n]*Frontend/i,
      `Frontend must be reported as failed, got: ${res.content}`,
    )
  })

  t.test("tools", "delegate known agent with empty reply fails plainly", async () => {
    const parent = uniqueParent("delegate-empty")
    const fake = delegateFake({ prompt: async () => ({}), context: async () => [] })
    const res = await runDelegate(fake, parent)
    assert.match(res.content, /\[Teammate Failed\]/, `empty reply must fail, got: ${res.content}`)
    assert.ok(!/\[Teammate Completed\]/.test(res.content), "must not claim completion")
    assert.ok(globalTracker.list(parent).every((m) => m.status === "error"))
  })

  t.test("tools", "delegate context outcome failed fails plainly", async () => {
    const parent = uniqueParent("delegate-context-failed")
    const fake = delegateFake({
      prompt: async () => ({}),
      context: async () => [{ type: "idle", outcome: "failed", error: "Agent not found" }],
    })
    const res = await runDelegate(fake, parent)
    assert.match(res.content, /\[Teammate Failed\]/, `failed outcome must fail, got: ${res.content}`)
    assert.ok(!/\[Teammate Completed\]/.test(res.content), "must not claim completion")
  })

  t.test("tools", "delegate context error part fails plainly", async () => {
    const parent = uniqueParent("delegate-context-error")
    const fake = delegateFake({
      prompt: async () => ({}),
      context: async () => [
        { type: "assistant", content: [{ type: "error", error: "model exploded" }] },
      ],
    })
    const res = await runDelegate(fake, parent)
    assert.match(res.content, /\[Teammate Failed\]/, `error part must fail, got: ${res.content}`)
    assert.ok(!/\[Teammate Completed\]/.test(res.content), "must not claim completion")
  })

  t.test("tools", "delegate prompt rejecting fails plainly", async () => {
    const parent = uniqueParent("delegate-prompt-reject")
    const fake = delegateFake({
      prompt: async () => {
        throw new Error("prompt blew up")
      },
    })
    const res = await runDelegate(fake, parent)
    assert.match(res.content, /\[Teammate Failed\]/, `prompt rejection must fail, got: ${res.content}`)
    assert.ok(res.content.includes("prompt blew up"), "real error must be reported")
  })

  t.test("tools", "delegate wait rejecting but valid deliverable in context succeeds", async () => {
    const parent = uniqueParent("delegate-wait-reject-ok")
    const fake = delegateFake({
      wait: async () => {
        throw new Error("wait unsupported")
      },
      prompt: async () => ({}),
      context: async () => [
        { type: "assistant", content: [{ type: "text", text: "real deliverable" }] },
      ],
    })
    const res = await runDelegate(fake, parent)
    assert.ok(
      res.content.includes("real deliverable"),
      `valid deliverable must survive a wait error, got: ${res.content}`,
    )
    assert.ok(!/\[Teammate Failed\]/.test(res.content), "must not report false failure")
  })

  t.test("tools", "delegate wait rejecting with no deliverable fails plainly", async () => {
    const parent = uniqueParent("delegate-wait-reject-empty")
    const fake = delegateFake({
      wait: async () => {
        throw new Error("wait timed out")
      },
      prompt: async () => ({}),
      context: async () => [],
    })
    const res = await runDelegate(fake, parent)
    assert.match(res.content, /\[Teammate Failed\]/, `no deliverable must fail, got: ${res.content}`)
  })

  t.test("tools", "delegate context throwing but prompt text valid succeeds", async () => {
    const parent = uniqueParent("delegate-context-throw")
    const fake = delegateFake({
      prompt: async () => ({ text: "prompt deliverable" }),
      context: async () => {
        throw new Error("context unavailable")
      },
    })
    const res = await runDelegate(fake, parent)
    assert.ok(
      res.content.includes("prompt deliverable"),
      `valid prompt text must survive a context error, got: ${res.content}`,
    )
    assert.ok(!/\[Teammate Failed\]/.test(res.content), "must not report false failure")
  })

  t.test("tools", "delegate custom agent name passes through unchanged", async () => {
    const parent = uniqueParent("delegate-custom")
    const fake = delegateFake({})
    const res = await runDelegate(fake, parent, "My Custom Agent")
    assert.equal(fake.createCalls.length, 1)
    assert.equal(
      fake.createCalls[0].agent,
      "My Custom Agent",
      "custom agent names must pass through exactly, not slugified or rejected",
    )
    assert.ok(res.content.includes("delegate ok"), `custom agent reply should come back: ${res.content}`)
  })

  t.test("tools", "terminate cleans up worktree recorded from a non-main base branch", async () => {
    const parent = uniqueParent("terminate-develop")
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "agent-teams-terminate-"))
    const previousCwd = process.cwd()
    try {
      const git = async (...args: string[]) =>
        (await exec("git", args, { cwd: repo })).stdout.trim()
      await git("init", "-q", "-b", "main")
      await git("config", "user.email", "test@test.local")
      await git("config", "user.name", "Test")
      await fs.writeFile(path.join(repo, "README.md"), "hello\n")
      await git("add", "-A")
      await git("commit", "-qm", "init")
      await git("checkout", "-qb", "develop")
      const sandbox = await WorktreeManager.createSandbox(repo, "Backend", "term0001")
      assert.equal(sandbox.baseBranch, "develop", "sandbox must record develop as its base")
      const sessionId = registerMember(parent, "Backend", "backend-architect")
      globalTracker.update(sessionId, {
        worktreePath: sandbox.worktreePath,
        worktreeBranch: sandbox.branchName,
        worktreeBaseBranch: "develop",
      })
      const interrupted: string[] = []
      const ctx = {
        session: {
          interrupt: async (input: { sessionID: string }) => {
            interrupted.push(input.sessionID)
          },
          prompt: async () => {},
        },
      } as any
      process.chdir(repo)
      const tool = createTerminateTool(ctx)
      const res = await tool.execute({ target: sessionId }, { sessionID: parent })
      assert.match(res.content, /Terminated/, `terminate should report success: ${res.content}`)
      assert.deepEqual(interrupted, [sessionId], "the running session should be interrupted")
      await assert.rejects(fs.access(sandbox.worktreePath), "worktree folder should be cleaned up")
      assert.equal(await git("branch", "--show-current"), "develop", "base branch untouched")
      assert.equal(await fs.readFile(path.join(repo, "README.md"), "utf-8"), "hello\n")
      const member = globalTracker.list(parent).find((m) => m.sessionId === sessionId)
      assert.equal(member?.status, "terminated")
      assert.equal(member?.worktreeBaseBranch, "develop", "recorded base branch must be develop")
    } finally {
      process.chdir(previousCwd)
      await fs.rm(repo, { recursive: true, force: true })
    }
  })

  t.test("tools", "delegate worktree uses ctx location directory, not process cwd", async () => {
    const parent = uniqueParent("delegate-location")
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "agent-teams-location-"))
    try {
      const git = async (...args: string[]) =>
        (await exec("git", args, { cwd: repo })).stdout.trim()
      await git("init", "-q", "-b", "main")
      await git("config", "user.email", "test@test.local")
      await git("config", "user.name", "Test")
      await fs.writeFile(path.join(repo, "README.md"), "hello\n")
      await git("add", "-A")
      await git("commit", "-qm", "init")
      // process.cwd() is the plugin repo, NOT this temp repo: the exact
      // live failure. ctx.location.directory must win.
      const createCalls: Record<string, unknown>[] = []
      const ctx = {
        location: { directory: repo },
        session: {
          create: async (input: Record<string, unknown>) => {
            createCalls.push(input)
            return { id: `sess_child_loc_${Date.now()}` }
          },
          move: async () => {},
          prompt: async () => ({ text: "delegate ok" }),
          context: async () => [
            { type: "assistant", content: [{ type: "text", text: "delegate ok" }] },
          ],
        },
      } as any
      const tool = createDelegateTool(ctx)
      const res = await tool.execute(
        { team_name: "Backend", agent_type: "backend-architect", prompt: "do it", worktree: true },
        { sessionID: parent },
      )
      assert.match(res.content, /Teammate Completed/, `delegate should complete: ${res.content}`)
      const loc = (createCalls[0] as any)?.location?.directory as string
      assert.ok(loc && loc.startsWith(repo), `child session must run in a worktree under ctx location repo, got ${loc}`)
    } finally {
      await fs.rm(repo, { recursive: true, force: true })
    }
  })

  t.test("tools", "terminate uses ctx location directory, not process cwd", async () => {
    const parent = uniqueParent("terminate-location")
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "agent-teams-termloc-"))
    try {
      const git = async (...args: string[]) =>
        (await exec("git", args, { cwd: repo })).stdout.trim()
      await git("init", "-q", "-b", "main")
      await git("config", "user.email", "test@test.local")
      await git("config", "user.name", "Test")
      await fs.writeFile(path.join(repo, "README.md"), "hello\n")
      await git("add", "-A")
      await git("commit", "-qm", "init")
      const sandbox = await WorktreeManager.createSandbox(repo, "Backend", "termloc1")
      const sessionId = registerMember(parent, "Backend", "backend-architect")
      globalTracker.update(sessionId, {
        worktreePath: sandbox.worktreePath,
        worktreeBranch: sandbox.branchName,
        worktreeBaseBranch: "main",
      })
      const ctx = {
        location: { directory: repo },
        session: { interrupt: async () => {}, prompt: async () => {} },
      } as any
      // Deliberately no process.chdir(repo): ctx location must be enough.
      const tool = createTerminateTool(ctx)
      const res = await tool.execute({ target: sessionId }, { sessionID: parent })
      assert.match(res.content, /Terminated/, `terminate should report success: ${res.content}`)
      await assert.rejects(fs.access(sandbox.worktreePath), "worktree folder should be cleaned up")
    } finally {
      await fs.rm(repo, { recursive: true, force: true })
    }
  })

  t.test("tools", "delegate moves child session into worktree before prompt", async () => {
    const parent = uniqueParent("delegate-move")
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "agent-teams-move-"))
    try {
      const git = async (...args: string[]) =>
        (await exec("git", args, { cwd: repo })).stdout.trim()
      await git("init", "-q", "-b", "main")
      await git("config", "user.email", "test@test.local")
      await git("config", "user.name", "Test")
      await fs.writeFile(path.join(repo, "README.md"), "hello\n")
      await git("add", "-A")
      await git("commit", "-qm", "init")
      const order: string[] = []
      const moveCalls: any[] = []
      const ctx = {
        location: { directory: repo },
        session: {
          create: async () => { order.push("create"); return { id: `sess_move_${Date.now()}` } },
          move: async (input: any) => { order.push("move"); moveCalls.push(input) },
          prompt: async () => { order.push("prompt"); return { text: "delegate ok" } },
          context: async () => [
            { type: "assistant", content: [{ type: "text", text: "delegate ok" }] },
          ],
        },
      } as any
      const tool = createDelegateTool(ctx)
      const res = await tool.execute(
        { team_name: "Backend", agent_type: "backend-architect", prompt: "do it", worktree: true },
        { sessionID: parent },
      )
      assert.match(res.content, /Teammate Completed/, res.content)
      assert.deepEqual(order, ["create", "move", "prompt"], "move must happen after create, before prompt")
      assert.ok(
        String(moveCalls[0]?.directory).startsWith(path.join(repo, ".opencode", "worktrees")),
        `move target must be the sandbox worktree, got ${moveCalls[0]?.directory}`,
      )
    } finally {
      await fs.rm(repo, { recursive: true, force: true })
    }
  })

  t.test("tools", "delegate move failure fails plainly, prompt never sent, worktree preserved", async () => {
    const parent = uniqueParent("delegate-move-fail")
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "agent-teams-movefail-"))
    try {
      const git = async (...args: string[]) =>
        (await exec("git", args, { cwd: repo })).stdout.trim()
      await git("init", "-q", "-b", "main")
      await git("config", "user.email", "test@test.local")
      await git("config", "user.name", "Test")
      await fs.writeFile(path.join(repo, "README.md"), "hello\n")
      await git("add", "-A")
      await git("commit", "-qm", "init")
      let promptCalled = false
      const childId = `sess_movefail_${Date.now()}`
      const ctx = {
        location: { directory: repo },
        session: {
          create: async () => ({ id: childId }),
          move: async () => { throw new Error("move refused") },
          prompt: async () => { promptCalled = true; return { text: "should not happen" } },
          context: async () => [],
        },
      } as any
      const tool = createDelegateTool(ctx)
      const res = await tool.execute(
        { team_name: "Backend", agent_type: "backend-architect", prompt: "do it", worktree: true },
        { sessionID: parent },
      )
      assert.match(res.content, /Teammate Failed/, res.content)
      assert.match(res.content, /move refused/, res.content)
      assert.equal(promptCalled, false, "prompt must never be sent when move fails")
      const member = globalTracker.list(parent).find((m) => m.sessionId === childId)
      assert.equal(member?.status, "error")
      assert.ok(member?.worktreePath, "tracker must keep preserved worktree path")
      await fs.access(member!.worktreePath!)
    } finally {
      await fs.rm(repo, { recursive: true, force: true })
    }
  })

  t.test("tools", "delegate ignores earlier turn error when latest idle outcome succeeded", async () => {
    const parent = uniqueParent("delegate-recovered")
    const fake = delegateFake({
      prompt: async () => ({}),
      context: async () => [
        { type: "assistant", content: [{ type: "error", error: "transient glitch" }] },
        { type: "idle", outcome: "failed", error: { type: "api_error", code: 503 } },
        { type: "assistant", content: [{ type: "text", text: "recovered answer" }] },
        { type: "idle", outcome: "succeeded" },
      ],
    })
    const res = await runDelegate(fake, parent)
    assert.match(res.content, /\[Teammate Completed\]/, res.content)
    assert.ok(res.content.includes("recovered answer"), res.content)
  })

  t.test("tools", "delegate formats plain error objects without message as JSON", async () => {
    const parent = uniqueParent("delegate-object-error")
    const fake = delegateFake({
      prompt: async () => ({}),
      context: async () => [
        { type: "idle", outcome: "failed", error: { type: "api_error", code: 500 } },
      ],
    })
    const res = await runDelegate(fake, parent)
    assert.match(res.content, /\[Teammate Failed\]/, res.content)
    assert.ok(!res.content.includes("[object Object]"), `must not emit [object Object]: ${res.content}`)
    assert.ok(res.content.includes("api_error"), `expected JSON error details, got: ${res.content}`)
  })

  t.test("tools", "delegate marks header clearly when worktree changes are not merged", async () => {
    const parent = uniqueParent("delegate-unmerged")
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "agent-teams-unmerged-"))
    try {
      const git = async (...args: string[]) =>
        (await exec("git", args, { cwd: repo })).stdout.trim()
      await git("init", "-q", "-b", "main")
      await git("config", "user.email", "test@test.local")
      await git("config", "user.name", "Test")
      await fs.writeFile(path.join(repo, "README.md"), "hello\n")
      await git("add", "-A")
      await git("commit", "-qm", "init")
      // Dirty main folder forces reconcile to preserve the branch unmerged.
      await fs.writeFile(path.join(repo, "README.md"), "user mid-edit\n")
      let workDir = ""
      const childId = `sess_unmerged_${Date.now()}`
      const ctx = {
        location: { directory: repo },
        session: {
          create: async () => ({ id: childId }),
          move: async (input: any) => { workDir = input.directory },
          prompt: async () => {
            await fs.writeFile(path.join(workDir, "feature.txt"), "teammate work\n")
            return { text: "done" }
          },
          context: async () => [],
        },
      } as any
      const tool = createDelegateTool(ctx)
      const res = await tool.execute(
        { team_name: "Backend", agent_type: "backend-architect", prompt: "do it", worktree: true },
        { sessionID: parent },
      )
      assert.match(res.content, /\[Teammate Completed - Changes Not Merged\]/, res.content)
      assert.match(res.content, /\[Git Warning\]/, res.content)
      const member = globalTracker.list(parent).find((m) => m.sessionId === childId)
      assert.ok(member?.error, "tracker should record reconciliation error")
    } finally {
      await fs.rm(repo, { recursive: true, force: true })
    }
  })

  t.test("tools", "terminate reports preserved dirty worktree instead of cleaned up", async () => {
    const parent = uniqueParent("terminate-dirty")
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "agent-teams-termdirty-"))
    try {
      const git = async (...args: string[]) =>
        (await exec("git", args, { cwd: repo })).stdout.trim()
      await git("init", "-q", "-b", "main")
      await git("config", "user.email", "test@test.local")
      await git("config", "user.name", "Test")
      await fs.writeFile(path.join(repo, "README.md"), "hello\n")
      await git("add", "-A")
      await git("commit", "-qm", "init")
      const sandbox = await WorktreeManager.createSandbox(repo, "Backend", "termdirty")
      await fs.writeFile(path.join(sandbox.worktreePath, "unsaved.txt"), "wip\n")
      const sessionId = registerMember(parent, "Backend", "backend-architect")
      globalTracker.update(sessionId, {
        worktreePath: sandbox.worktreePath,
        worktreeBranch: sandbox.branchName,
        worktreeBaseBranch: "main",
      })
      const ctx = {
        location: { directory: repo },
        session: { interrupt: async () => {}, prompt: async () => {} },
      } as any
      const tool = createTerminateTool(ctx)
      const res = await tool.execute({ target: sessionId }, { sessionID: parent })
      assert.match(res.content, /Preserved worktree\/branch/, res.content)
      assert.equal(await fs.readFile(path.join(sandbox.worktreePath, "unsaved.txt"), "utf-8"), "wip\n")
    } finally {
      await fs.rm(repo, { recursive: true, force: true })
    }
  })
}

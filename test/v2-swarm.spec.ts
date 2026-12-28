import { Harness } from "./harness.js"
import { registerAgentTests } from "./agents.spec.js"
import { registerCliTests } from "./cli.spec.js"
import { registerToolTests } from "./tools.spec.js"
import { registerWorktreeTests } from "./worktree.spec.js"

async function runTests(): Promise<void> {
  console.log("==================================================")
  console.log(" Running Agent-Teams v2 Test Suite")
  console.log("==================================================")

  const harness = new Harness()
  registerWorktreeTests(harness)
  registerAgentTests(harness)
  registerCliTests(harness)
  registerToolTests(harness)

  const failures = await harness.run()
  if (failures > 0) process.exit(1)
}

runTests().catch((err) => {
  console.error("Test Suite Failed:", err)
  process.exit(1)
})

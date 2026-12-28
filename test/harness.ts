export type TestFn = () => Promise<void> | void

export interface TestCase {
  area: string
  name: string
  fn: TestFn
}

export class Harness {
  readonly cases: TestCase[] = []

  test(area: string, name: string, fn: TestFn): void {
    this.cases.push({ area, name, fn })
  }

  async run(): Promise<number> {
    let passed = 0
    const failures: { area: string; name: string; error: unknown }[] = []
    let currentArea = ""

    for (const c of this.cases) {
      if (c.area !== currentArea) {
        currentArea = c.area
        console.log(`\n=== ${currentArea} ===`)
      }
      try {
        await c.fn()
        passed++
        console.log(`  ✓ ${c.name}`)
      } catch (error) {
        failures.push({ area: c.area, name: c.name, error })
        console.log(`  ✗ ${c.name}`)
        const message = error instanceof Error ? error.message : String(error)
        for (const line of message.split("\n")) console.log(`      ${line}`)
      }
    }

    console.log("\n==================================================")
    console.log(` ${passed} passed, ${failures.length} failed, ${this.cases.length} total`)
    if (failures.length > 0) {
      console.log(" Failing tests:")
      for (const f of failures) console.log(`   - [${f.area}] ${f.name}`)
    }
    console.log("==================================================")
    return failures.length
  }
}

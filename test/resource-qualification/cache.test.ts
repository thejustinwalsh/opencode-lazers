import { expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { runOwnedTestProcess } from "../../src/audit/wasm/owned-test-process.ts"

for (const scenario of ["weights", "tokenizer"])
  test(`production Omni cache: ${scenario}`, async () => {
    // Dependency fault injection stays in its own process, never in the normal suites.
    const result = await runOwnedTestProcess(
      [process.execPath, fileURLToPath(new URL("./cache.probe.ts", import.meta.url)), scenario],
      { timeoutMs: 30_000 },
    )
    expect(result.stderr).toBe("")
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({
      scenario,
      destroyed: 1,
    })
  })

for (const scenario of ["omni-unload", "omni-failure", "d1-unload", "d1-failure"])
  test(`adapter range retirement: ${scenario}`, async () => {
    const result = await runOwnedTestProcess(
      [
        process.execPath,
        fileURLToPath(new URL("./retirement.probe.ts", import.meta.url)),
        scenario,
      ],
      { timeoutMs: 30_000 },
    )
    expect(result.stderr).toBe("")
    expect(result.exitCode).toBe(0)
    const receipt = JSON.parse(result.stdout)
    expect(receipt.scenario).toBe(scenario)
    expect(receipt.destroyed).toBe(1)
    expect(receipt.startedReads).toBe(scenario.startsWith("d1-") ? 4 : 2)
  })

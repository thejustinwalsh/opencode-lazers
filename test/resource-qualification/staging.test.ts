import { expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { runOwnedTestProcess } from "../../src/audit/wasm/owned-test-process.ts"

test("installed assembler and default binder bound completed chunks and submitted uploads", async () => {
  const result = await runOwnedTestProcess(
    [process.execPath, fileURLToPath(new URL("./staging.probe.ts", import.meta.url))],
    { timeoutMs: 60_000 },
  )
  expect(result.exitCode).toBe(0)
  expect(result.stderr).toBe("")
  const receipt = JSON.parse(result.stdout)
  expect(receipt.series).toHaveLength(3)
  for (const sample of receipt.series) {
    expect(sample.peakLiveChunks).toBeLessThanOrEqual(5)
    expect(sample.peakPending).toBeLessThanOrEqual(receipt.tensorBytes)
    expect(sample.steadyPending).toBe(0)
    expect(sample.fences).toBe(sample.scenario === "cancel" ? 1 : 6)
    expect(sample.residentGpuBytes).toBe(receipt.tensorBytes * sample.fences)
  }
})

import { expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { runOwnedTestProcess } from "../src/audit/wasm/owned-test-process.ts"

test("normal release staging installs the corrected local ruNNtime in a fresh consumer", async () => {
  const result = await runOwnedTestProcess(
    [
      process.execPath,
      fileURLToPath(new URL("../test/resource-qualification/package.probe.ts", import.meta.url)),
    ],
    { timeoutMs: 110_000 },
  )
  expect(result.exitCode).toBe(0)
  const receipt = JSON.parse(result.stdout.trim().split("\n").at(-1)!)
  expect(receipt.installed).toBe(true)
  expect(receipt.reviewSmoke).toBe(true)
  expect(receipt.nativeBinaries).toBe(0)
})

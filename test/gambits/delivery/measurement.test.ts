import { expect, test } from "bun:test"
import { fixture } from "./fixture.ts"
import { deliveryPage, lookupPage } from "../../../src/gambits/delivery/records.ts"

test("fixture measures prepared token and full lookup overhead, without claiming provider consumption or benefit", async () => {
  const f = await fixture()
  f.gambits.setSettings(f.projectKey, { initializedAt: Date.now() })
  const attempt = await f.taskAndAttempt()
  await f.fetch(attempt)
  await f.fetch(attempt)
  const receipt = deliveryPage(f.repository, f.projectKey)[0]!.receipt
  const lookups = lookupPage(f.repository, f.projectKey)
  expect(receipt.tokens).toBe(await f.index.countTokens(receipt.text))
  expect(lookups).toHaveLength(2)
  expect(lookups.map((lookup) => lookup.result)).toEqual(["prepared", "empty"])
  console.info(
    "Gambit fixture measurement",
    JSON.stringify({
      sourceFiles: f.inventory.coverage.scannedFiles,
      deliveries: 1,
      adviceTokens: receipt.tokens,
      firstLookupMs: Math.round(lookups[0]!.elapsed_ms * 100) / 100,
      rereadLookupMs: Math.round(lookups[1]!.elapsed_ms * 100) / 100,
      basis:
        "fixture wall time and o200k_base; no inference, cost or active-effort benefit measurement",
    }),
  )
})

import assert from "node:assert/strict"
import { readFeatureSettings } from "../src/webgpu/settings-read.ts"
import { defaultFeatures } from "../src/webgpu/features.ts"

const references: WeakRef<object>[] = []
async function polls() {
  for (let i = 0; i < 20; i++) {
    const owner = { identity: i }
    await readFeatureSettings(owner, async () => defaultFeatures(false), 0)
    references.push(new WeakRef(owner))
  }
}
await polls()
for (let i = 0; i < 8; i++) {
  // End WeakRef's keep-alive window before collection in this dedicated process.
  await new Promise<void>((resolve) => setImmediate(resolve))
  Bun.gc(true)
}
const retained = references.filter((reference) => reference.deref()).length
assert.equal(retained, 0, "The shared settings cache must not own retired service authorities")
console.log(JSON.stringify({ authorities: references.length, retained }))

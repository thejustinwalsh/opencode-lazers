import { mock } from "bun:test"
import assert from "node:assert/strict"
import { getEventListeners } from "node:events"
import type { RangeSource } from "runntime/zoo"

const scenario = process.argv[2]
assert.ok(scenario, "a retirement scenario argument is required")
const parent = new AbortController()
const reads: AbortSignal[] = []
let pending: Promise<PromiseSettledResult<Uint8Array>[]> | undefined
let paths: { modelPath: RangeSource; projectorPath: RangeSource } | undefined
let decisionPath: RangeSource | undefined
let destroyed = 0
const turn = () => new Promise<void>((resolve) => setImmediate(resolve))
mock.module("typegpu", () => ({
  default: {
    init: async () => ({
      device: { lost: new Promise(() => {}), destroy() {} },
      destroy: () => {
        destroyed++
      },
    }),
  },
}))
mock.module("../../src/webgpu/device-limits", () => ({
  adapterBufferLimits: async () => ({}),
  D1_MAX_BUFFER_BYTES: 512 * 1024 * 1024,
}))
mock.module("runntime/zoo", () => ({
  initRunntime() {},
  models: { d1: { D1_OMNI_600M: { Q8: {} } } },
  createLfm3Omni: async (config: typeof paths) => {
    paths = config
    if (scenario === "omni-failure") {
      pending = Promise.allSettled([paths!.modelPath.read(0, 4), paths!.projectorPath.read(0, 4)])
      await turn()
      throw new Error("upload failed")
    }
    return { async dispose() {} }
  },
  createD1Decider: async (config: { modelPath: RangeSource }) => {
    decisionPath = config.modelPath
    if (scenario === "d1-unload") return { async dispose() {} }
    pending = Promise.allSettled(Array.from({ length: 16 }, () => config.modelPath.read(0, 4)))
    await turn()
    throw new Error("upload failed")
  },
}))
const { loadRunntimeOmni, loadRunntimeDecision } =
  await import("../../src/webgpu/runntime-adapter.ts")
const options = {
  signal: parent.signal,
  read: async (id: string, _offset: number, length: number, signal?: AbortSignal) => {
    if (id === "tokenizer") return Buffer.alloc(length).toString("base64")
    assert.ok(signal)
    reads.push(signal)
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve()
      else signal.addEventListener("abort", () => resolve(), { once: true })
    })
    return "AAAAAA=="
  },
}
try {
  if (scenario === "omni-unload") {
    const model = await loadRunntimeOmni(options)
    assert.equal(getEventListeners(parent.signal, "abort").length, 0)
    // The original load deadline must not kill lazy inference-time embedding reads.
    parent.abort(new Error("load request ended"))
    pending = Promise.allSettled([paths!.modelPath.read(0, 4), paths!.projectorPath.read(0, 4)])
    await turn()
    assert.equal(reads.length, 2)
    assert.ok(reads.every((signal) => !signal.aborted))
    await model.dispose()
  } else if (scenario === "d1-unload") {
    const model = await loadRunntimeDecision(options)
    pending = Promise.allSettled(Array.from({ length: 16 }, () => decisionPath!.read(0, 4)))
    await turn()
    await model.dispose()
  } else {
    const load = scenario === "d1-failure" ? loadRunntimeDecision : loadRunntimeOmni
    await assert.rejects(load(options), /upload failed/)
  }
  assert.ok(reads.length > 0)
  assert.equal(getEventListeners(parent.signal, "abort").length, 0)
  assert.ok(
    reads.every((signal) => signal.aborted),
    "all model and projector reads must retire with their owner",
  )
  const started = reads.length
  const late = scenario.startsWith("d1-") ? decisionPath! : paths!.projectorPath
  await assert.rejects(late.read(0, 4))
  assert.equal(reads.length, started)
  assert.equal(destroyed, 1)
  console.log(JSON.stringify({ scenario, startedReads: reads.length, destroyed }))
} finally {
  parent.abort()
  await pending
}

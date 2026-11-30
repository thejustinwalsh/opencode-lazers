import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { getEventListeners } from "node:events"
import type { RangeSource } from "runntime/zoo"
import { cachedModelRangeSource } from "../../src/webgpu/runntime-adapter.ts"
import { MAX_READ_BYTES } from "../../src/webgpu/manifest.ts"

// Exercise the shipped safetensors reader, not a reimplementation of its prefetch.
// This private import is probe-only; production continues to use runntime/zoo.
async function pinnedReader() {
  const zoo = import.meta.resolve("runntime/zoo")
  const source = await readFile(new URL(zoo), "utf8")
  const shared = source.match(/from "(\.\.\/classifier-[^"]+\.mjs)"/)?.[1]
  if (!shared) throw new Error("Requalify the pinned ruNNtime reader after a package change")
  const module = (await import(new URL(shared, zoo).href)) as {
    ft(source: RangeSource): Promise<{
      tensors: Map<string, { f32(): Promise<Float32Array> }>
    }>
  }
  return module.ft
}

function fixture(tableBytes: number) {
  const json = JSON.stringify({
    "encoder.embed_tokens.weight": {
      dtype: "F32",
      shape: [tableBytes / 4],
      data_offsets: [0, tableBytes],
    },
  })
  const header = Buffer.from(json.padEnd(Math.ceil(json.length / 8) * 8))
  const prefix = Buffer.alloc(8 + header.length)
  prefix.writeBigUInt64LE(BigInt(header.length))
  prefix.set(header, 8)
  return (offset: number, length: number) => {
    const bytes = Buffer.alloc(length)
    if (offset < prefix.length)
      prefix.copy(bytes, 0, offset, Math.min(prefix.length, offset + length))
    return bytes.toString("base64")
  }
}

test("the pinned safetensors reader shares four IPC slots across concurrent chunk ranges", async () => {
  const tableBytes = 32 * 1024 * 1024
  const bytes = fixture(tableBytes)
  let active = 0
  let peak = 0
  let peakBytes = 0
  let activeBytes = 0
  const controller = new AbortController()
  const source = cachedModelRangeSource(
    "weights",
    async (_id, offset, length) => {
      active++
      activeBytes += length
      peak = Math.max(peak, active)
      peakBytes = Math.max(peakBytes, activeBytes)
      try {
        await new Promise<void>((resolve) => setImmediate(resolve))
        return bytes(offset, length)
      } finally {
        active--
        activeBytes -= length
      }
    },
    controller.signal,
  )
  const open = await pinnedReader()
  const weights = await open(source)
  const table = await weights.tensors.get("encoder.embed_tokens.weight")!.f32()
  expect(table.byteLength).toBe(tableBytes)
  expect(table.every((value) => value === 0)).toBe(true)
  expect(active).toBe(0)
  expect(peak).toBe(4)
  expect(peakBytes).toBeLessThanOrEqual(4 * MAX_READ_BYTES)
  console.log(
    JSON.stringify({
      reader: "runntime/625c05e",
      tableBytes,
      peakReads: peak,
      peakRequestedBytes: peakBytes,
    }),
  )
})

test("cancelling queued ranges starts no more cache reads and removes wait listeners", async () => {
  const controller = new AbortController()
  let started = 0
  const signals: AbortSignal[] = []
  const finish: (() => void)[] = []
  const source = cachedModelRangeSource(
    "model",
    async (_id, _offset, _length, signal) => {
      signals.push(signal!)
      started++
      await new Promise<void>((resolve) => finish.push(resolve))
      return "AAAAAA=="
    },
    controller.signal,
  )
  const reads = Array.from({ length: 16 }, () => source.read(0, 4))
  const settled = Promise.allSettled(reads)
  await new Promise<void>((resolve) => setImmediate(resolve))
  const beforeAbort = started
  controller.abort(new Error("model retired"))
  finish.forEach((resolve) => resolve())
  const results = await settled
  expect(beforeAbort).toBe(4)
  expect(results.every((result) => result.status === "rejected")).toBe(true)
  expect(started).toBe(4)
  expect(signals.every((signal) => getEventListeners(signal, "abort").length === 0)).toBe(true)
})

test("a refused IPC read releases its slot without cancelling an unrelated range", async () => {
  let active = 0
  const source = cachedModelRangeSource(
    "model",
    async (_id, offset, length) => {
      active++
      try {
        await new Promise<void>((resolve) => setImmediate(resolve))
        if (offset === 0) throw new Error("cache read failed")
        return Buffer.alloc(length, 7).toString("base64")
      } finally {
        active--
      }
    },
    new AbortController().signal,
  )
  const failed = source.read(0, 4 * MAX_READ_BYTES)
  const healthy = source.read(8 * MAX_READ_BYTES, 8 * MAX_READ_BYTES + 4)
  await expect(failed).rejects.toThrow("cache read failed")
  await expect(healthy).resolves.toEqual(Uint8Array.of(7, 7, 7, 7))
  expect(active).toBe(0)
})

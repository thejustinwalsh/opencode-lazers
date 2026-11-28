import { describe, expect, test } from "bun:test"
import { mapBounded } from "./bounded.ts"

describe("mapBounded", () => {
  test("never exceeds the requested concurrency and preserves input order", async () => {
    let active = 0
    let peak = 0
    const result = await mapBounded(
      [0, 1, 2, 3, 4, 5, 6],
      2,
      new AbortController().signal,
      async (value) => {
        active++
        peak = Math.max(peak, active)
        await Promise.resolve()
        active--
        return value * 2
      },
    )
    expect(peak).toBe(2)
    expect(result).toEqual([0, 2, 4, 6, 8, 10, 12])
  })

  test("a failure aborts sibling work and prevents queued operations", async () => {
    let started = 0
    const failure = new Error("failed")
    const promise = mapBounded(
      [0, 1, 2, 3],
      2,
      new AbortController().signal,
      async (value, _index, signal) => {
        started++
        if (value === 0) throw failure
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true })
        })
        return value
      },
    )
    await expect(promise).rejects.toBe(failure)
    expect(started).toBe(2)
  })

  test("external cancellation propagates to active work", async () => {
    const controller = new AbortController()
    const reason = new Error("cancelled")
    const promise = mapBounded(
      [1, 2],
      2,
      controller.signal,
      (_value, _index, signal) =>
        new Promise<number>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true })
        }),
    )
    controller.abort(reason)
    await expect(promise).rejects.toBe(reason)
  })

  test("cancellation settles even if an operation ignores its abort signal", async () => {
    const controller = new AbortController()
    const never = new Promise<number>(() => {})
    const promise = mapBounded([1], 1, controller.signal, () => never)
    const reason = new Error("obsolete")
    controller.abort(reason)
    await expect(promise).rejects.toBe(reason)
  })
})

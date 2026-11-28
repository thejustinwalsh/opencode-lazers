import { describe, expect, test } from "bun:test"
import { createDeferredMeasurement } from "./deferred-measurement.ts"

function frameQueue() {
  let nextID = 0
  const pending = new Map<number, () => void>()
  return {
    request(run: () => void) {
      const id = ++nextID
      pending.set(id, run)
      return id
    },
    cancel(id: number) {
      pending.delete(id)
    },
    flush() {
      const callbacks = [...pending.values()]
      pending.clear()
      for (const callback of callbacks) callback()
    },
  }
}

describe("deferred observer measurement", () => {
  test("publishes once per frame and cancels when the measurement returns to its current value", () => {
    const frames = frameQueue()
    const values: number[] = []
    const measurement = createDeferredMeasurement(frames.request, frames.cancel, (value: number) =>
      values.push(value),
    )
    measurement.measure(720)
    measurement.measure(721)
    expect(values).toEqual([])
    frames.flush()
    expect(values).toEqual([721])
    measurement.measure(722)
    measurement.measure(721)
    frames.flush()
    expect(values).toEqual([721])
    measurement.dispose()
  })

  test("disposing cancels a queued update", () => {
    const frames = frameQueue()
    const values: number[] = []
    const measurement = createDeferredMeasurement(frames.request, frames.cancel, (value: number) =>
      values.push(value),
    )
    measurement.measure(720)
    measurement.dispose()
    frames.flush()
    expect(values).toEqual([])
  })
})

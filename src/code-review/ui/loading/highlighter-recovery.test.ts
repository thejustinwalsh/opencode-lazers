import { describe, expect, test } from "bun:test"
import { createHighlighterRecovery } from "./highlighter-recovery.ts"

describe("createHighlighterRecovery", () => {
  test("a released lease cannot retain another subscriber", () => {
    const recovery = createHighlighterRecovery(
      () => ({}),
      () => {},
    )
    const retired = recovery.acquire()
    retired.release()
    let notifications = 0
    const off = retired.subscribe(() => notifications++)
    const active = recovery.acquire()
    active.release()
    off()
    expect(notifications).toBe(0)
  })

  test("falls back after a worker failure, settles the pool and recovers on retry", () => {
    let fail!: () => void
    let created = 0
    let disposed = 0
    const recovery = createHighlighterRecovery(
      (onFailure) => {
        fail = onFailure
        return { id: ++created }
      },
      () => disposed++,
    )
    const first = recovery.acquire()
    const states: boolean[] = []
    first.subscribe((state) => states.push(state.degraded))
    expect(first.state()).toMatchObject({ pool: { id: 1 }, degraded: false })
    fail()
    expect(first.state()).toMatchObject({ pool: undefined, degraded: true })
    expect(disposed).toBe(1)
    first.retry()
    expect(first.state()).toMatchObject({ pool: { id: 2 }, degraded: false })
    expect(states).toEqual([false, true, false])
    first.release()
    expect(disposed).toBe(2)
  })

  test("shared leases keep the pool alive until the last reader leaves", () => {
    let disposed = 0
    const recovery = createHighlighterRecovery(
      () => ({}),
      () => disposed++,
    )
    const first = recovery.acquire()
    const second = recovery.acquire()
    first.release()
    expect(disposed).toBe(0)
    second.release()
    expect(disposed).toBe(1)
  })

  test("a missing worker creates an actionable degraded state", () => {
    const recovery = createHighlighterRecovery(
      () => undefined,
      () => {},
    )
    const lease = recovery.acquire()
    expect(lease.state()).toMatchObject({ pool: undefined, degraded: true })
    lease.retry()
    expect(lease.state()).toMatchObject({ pool: undefined, degraded: true })
    lease.release()
  })
})

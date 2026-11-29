import { expect, test } from "bun:test"
import { capacityLimit, fixture, runPlan, useRuntimeFixtureCleanup } from "./runtime.fixture.ts"

useRuntimeFixtureCleanup()

test("a resumed turn waiting for a delegated-agent slot is not a stalled worker", async () => {
  const clock = { now: Date.now() }
  const f = fixture({
    shared: true,
    delayed: true,
    taskFiles: [{ name: "a", path: "a.txt" }],
    now: () => clock.now,
    workerNoProgressWindowMs: 60_000,
  })
  await capacityLimit(f, 1)
  await runPlan(f)
  const interrupts: string[] = []
  f.host.interrupt = async (id) => {
    interrupts.push(id)
  }
  await f.runtime.tick()
  const attempt = f.store.attempts(f.receipt.planID)[0]!
  expect(f.sessions.get(attempt.session_id)!.busy).toBe(true)
  const capacity = f.runtime.delegatedAgentCapacity
  // Idle released the slot; a helper took it; the worker's next turn waits for admission.
  expect(await capacity.releaseRunnerSlot(attempt.id, attempt.session_id)).toBe(true)
  const helper = await capacity.ensureNativeQueued({
    parentSessionID: "owner",
    toolCallID: "occupy",
    agent: "research",
    description: "holds the only slot",
  })
  await capacity.waitForNative(helper, AbortSignal.timeout(1_000))
  const abort = new AbortController()
  const waiting = capacity.waitForRunnerSession(attempt.session_id, abort.signal).catch(() => {})
  for (let window = 0; window < 3; window++) {
    clock.now += 61_000
    await f.runtime.tick()
  }
  expect(interrupts).toEqual([])
  expect(f.store.plan(f.receipt.planID)?.state).toBe("running")
  // Admission opens the window: the turn is not interrupted for the time it waited.
  expect(await capacity.releaseNativeRequest(helper)).toBe(true)
  await waiting
  await f.runtime.tick()
  expect(interrupts).toEqual([])
  clock.now += 61_000
  await f.runtime.tick()
  expect(interrupts).toEqual([attempt.session_id])
  abort.abort()
})

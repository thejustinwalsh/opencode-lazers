import { expect, test } from "bun:test"
import { TaskRepository } from "../../src/storage.ts"
import { RunnerStore } from "../../src/runner/store.ts"
import {
  TaskRuntime,
  deferred,
  fixture,
  useRuntimeFixtureCleanup,
} from "../../src/runner/runtime.fixture.ts"

useRuntimeFixtureCleanup()

/**
 * Production shutdown order (`core.ts`): dispose the scheduler registration, `runtime.stop()`,
 * then `repository.close()`. A manual Start suspended on a host read when shutdown begins must
 * settle before `stop()` resolves; otherwise its continuation reads the closed repository,
 * whose lazy connection reopens a process-wide handle nothing releases.
 */
test("stop waits for a suspended Start, so closing the store afterwards is final", async () => {
  const f = fixture({ shared: true, startOnly: true })
  const repository = new TaskRepository(f.repository.path, f.root)
  const runtime = new TaskRuntime(new RunnerStore(repository), f.host, "project", undefined, {
    autoResumeInterrupted: false,
  })
  const hostRead = deferred<void>()
  const entered = deferred<void>()
  const session = f.host.session.bind(f.host)
  let suspended = false
  f.host.session = async (...args) => {
    if (!suspended) {
      suspended = true
      entered.resolve()
      await hostRead.promise
    }
    return session(...args)
  }
  const order: string[] = []
  const start = runtime.startTask({ taskID: f.tasks[0]!.id, revision: 1, sessionID: "owner" }).then(
    (result) => order.push(`start:${result.status}`),
    (error: Error) => order.push(`start-failed:${error.message}`),
  )
  try {
    await entered.promise
    const stopped = runtime.stop().then(() => order.push("stopped"))
    await Bun.sleep(20)
    expect(order).toEqual([])
    hostRead.resolve()
    await stopped
    await start
    expect(order[0]).toMatch(/^start/)
    expect(order.at(-1)).toBe("stopped")
    repository.close()
    await Bun.sleep(20)
    expect(repository.isClosed).toBe(true)
  } finally {
    hostRead.resolve()
    await runtime.stop()
    repository.close()
  }
})

test("a stopped runtime refuses Start and submission without touching its closed store", async () => {
  const f = fixture({ shared: true, startOnly: true })
  const repository = new TaskRepository(f.repository.path, f.root)
  const runtime = new TaskRuntime(new RunnerStore(repository), f.host, "project", undefined, {
    autoResumeInterrupted: false,
  })
  await runtime.stop()
  repository.close()
  await expect(
    runtime.startTask({ taskID: f.tasks[0]!.id, revision: 1, sessionID: "owner" }),
  ).rejects.toThrow("Task runtime is stopped")
  await expect(runtime.submitPlan({}, "owner")).rejects.toThrow("Task runtime is stopped")
  expect(repository.isClosed).toBe(true)
})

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
test.each(["session", "worker-model", "workspace"] as const)(
  "stop waits for Start suspended at %s without creating a plan after stop",
  async (stage) => {
    const f = fixture({ shared: true, startOnly: true })
    const repository = new TaskRepository(f.repository.path, f.root)
    const runtime = new TaskRuntime(new RunnerStore(repository), f.host, "project", undefined, {
      autoResumeInterrupted: false,
    })
    const hostRead = deferred<void>()
    const entered = deferred<void>()
    const session = f.host.session.bind(f.host)
    const workerModel = f.host.workerModel?.bind(f.host)
    const suspend = async () => {
      entered.resolve()
      await hostRead.promise
    }
    let reads = 0
    f.host.session = async (...args) => {
      reads++
      if ((stage === "session" && reads === 1) || (stage === "workspace" && reads === 2))
        await suspend()
      return session(...args)
    }
    f.host.workerModel = async () => {
      if (stage === "worker-model") await suspend()
      return workerModel?.()
    }
    const order: string[] = []
    const start = runtime
      .startTask({ taskID: f.tasks[0]!.id, revision: 1, sessionID: "owner" })
      .then(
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
      expect(order).toEqual(["start-failed:Scheduler registration was disposed", "stopped"])
      expect(f.store.execution(f.tasks[0]!.id)).toBeUndefined()
      repository.close()
      await Bun.sleep(20)
      expect(repository.isClosed).toBe(true)
    } finally {
      hostRead.resolve()
      await runtime.stop()
      repository.close()
    }
  },
)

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

test("stop refuses new submissions immediately, before its first await settles", async () => {
  const f = fixture({ shared: true, startOnly: true })
  const session = f.host.session.bind(f.host)
  let reads = 0
  f.host.session = async (...args) => {
    reads++
    return session(...args)
  }
  const stopped = f.runtime.stop()
  try {
    await expect(
      f.runtime.submitPlan(
        { ...f.inputFor(f.tasks, { requestID: "submit-after-stop" }), draft: true },
        "owner",
      ),
    ).rejects.toThrow("Task runtime is stopped")
    expect(reads).toBe(0)
    expect(f.store.execution(f.tasks[0]!.id)).toBeUndefined()
  } finally {
    await stopped
  }
})

test("stop drains an already admitted submission before the repository closes", async () => {
  const f = fixture({ shared: true, startOnly: true })
  const hostRead = deferred<void>()
  const entered = deferred<void>()
  const session = f.host.session.bind(f.host)
  f.host.session = async (...args) => {
    entered.resolve()
    await hostRead.promise
    return session(...args)
  }
  const order: string[] = []
  const submitted = f.runtime
    .submitPlan(
      { ...f.inputFor(f.tasks, { requestID: "admitted-before-stop" }), draft: true },
      "owner",
    )
    .then((result) => {
      order.push("submitted")
      return result
    })
  try {
    await entered.promise
    const stopped = f.runtime.stop().then(() => order.push("stopped"))
    await Bun.sleep(20)
    expect(order).toEqual([])
    hostRead.resolve()
    const receipt = await submitted
    await stopped
    expect(order).toEqual(["submitted", "stopped"])
    expect(receipt).toMatchObject({ status: "submitted" })
    expect(f.store.execution(f.tasks[0]!.id)).toBeDefined()
    f.repository.close()
    await Bun.sleep(20)
    expect(f.repository.isClosed).toBe(true)
  } finally {
    hostRead.resolve()
    await submitted.catch(() => undefined)
    await f.runtime.stop()
  }
})

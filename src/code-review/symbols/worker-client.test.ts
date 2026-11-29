import { expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import type { Worker } from "node:worker_threads"
import { runSymbolWorker } from "./worker-client.ts"

test("aborting waits for the owned parser worker to terminate", async () => {
  const controller = new AbortController()
  let finishTermination!: (threadID: number) => void
  let terminated = false
  let settled = false
  const termination = new Promise<number>((resolve) => {
    finishTermination = resolve
  })
  const worker = new EventEmitter() as EventEmitter & {
    postMessage: (message: unknown) => void
    terminate: () => Promise<number>
  }
  worker.postMessage = () => {}
  worker.terminate = () => {
    terminated = true
    return termination
  }

  const result = runSymbolWorker(
    { source: "export const value = 1", grammar: "typescript", indexID: "a".repeat(64) },
    controller.signal,
    { workerFactory: () => worker as unknown as Worker },
  )
  void result.catch(() => {
    settled = true
  })
  controller.abort()
  await Promise.resolve()
  expect(terminated).toBe(true)
  expect(settled).toBe(false)

  finishTermination(1)
  await expect(result).rejects.toMatchObject({ name: "AbortError" })
  expect(settled).toBe(true)
})

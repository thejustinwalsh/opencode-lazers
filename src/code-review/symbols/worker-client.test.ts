import { expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import type { Worker } from "node:worker_threads"
import { runSymbolWorker, runSymbolWorkerBatch } from "./worker-client.ts"

const batchRequest = {
  kind: "batch" as const,
  sources: [
    {
      source: "export const value = 1",
      grammar: "typescript" as const,
      indexID: "a".repeat(64),
    },
  ],
}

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

test("aborting waits for the owned batch parser worker to terminate", async () => {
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

  const result = runSymbolWorkerBatch(batchRequest, controller.signal, {
    workerFactory: () => worker as unknown as Worker,
  })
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

test("malformed batch parser messages reject after the owned worker terminates", async () => {
  let terminated = false
  const worker = new EventEmitter() as EventEmitter & {
    postMessage: (message: unknown) => void
    terminate: () => Promise<number>
  }
  worker.postMessage = () => {
    queueMicrotask(() => worker.emit("message", { ok: true, kind: "batch", results: "invalid" }))
  }
  worker.terminate = async () => {
    terminated = true
    return 1
  }

  const result = runSymbolWorkerBatch(batchRequest, new AbortController().signal, {
    workerFactory: () => worker as unknown as Worker,
  })
  await expect(result).rejects.toMatchObject({ name: "SymbolWorkerError" })
  expect(terminated).toBe(true)
})

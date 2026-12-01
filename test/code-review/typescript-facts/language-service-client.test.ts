import { EventEmitter } from "node:events"
import type { Worker } from "node:worker_threads"
import { expect, test } from "bun:test"
import { runTypeScriptReviewWorker } from "../../../src/code-review/providers/typescript/language-service-client.ts"
import type { TypeScriptReviewWorkerRequest } from "../../../src/code-review/providers/typescript/language-service-protocol.ts"

class ControlledWorker extends EventEmitter {
  terminated = 0

  postMessage(): void {}

  async terminate(): Promise<number> {
    this.terminated += 1
    return 0
  }
}

function request(): TypeScriptReviewWorkerRequest {
  return {
    comparison: {
      comparisonID: "cancelled-typescript-review",
      baseRevision: "base",
      headRevision: "head",
    },
    base: {
      side: "base",
      revision: "base",
      complete: true,
      files: [],
      entries: [],
      gaps: [],
    },
    head: {
      side: "head",
      revision: "head",
      complete: true,
      files: [],
      entries: [],
      gaps: [],
    },
  }
}

test("cancelling hosted TypeScript analysis terminates its owned worker", async () => {
  const controller = new AbortController()
  const worker = new ControlledWorker()
  const pending = runTypeScriptReviewWorker(request(), controller.signal, {
    workerFactory: () => worker as unknown as Worker,
  })

  controller.abort()

  await expect(pending).rejects.toMatchObject({ name: "AbortError" })
  expect(worker.terminated).toBe(1)
})

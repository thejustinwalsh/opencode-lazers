import { Worker } from "node:worker_threads"
import { workerURL } from "../../worker-url.ts"
import type { SymbolWorkerRequest } from "./worker-protocol.ts"
import { SymbolWorkerResponseSchema } from "./worker-protocol.ts"
import type { SymbolWorkerResult } from "./worker/index.ts"

class SymbolWorkerError extends Error {
  constructor() {
    super("Pinned symbol analysis is unavailable")
    this.name = "SymbolWorkerError"
  }
}

function cancelled(): DOMException {
  return new DOMException("Pinned symbol analysis was cancelled", "AbortError")
}

export function runSymbolWorker(
  request: SymbolWorkerRequest,
  signal: AbortSignal,
  options: { workerFactory?: () => Worker } = {},
): Promise<SymbolWorkerResult> {
  if (signal.aborted) return Promise.reject(cancelled())
  let worker: Worker
  try {
    const bundled = !new URL(import.meta.url).pathname.endsWith(".ts")
    const workerPath = bundled ? "./code-review-symbols-worker" : "./worker/index"
    worker = options.workerFactory?.() ?? new Worker(workerURL(workerPath, import.meta.url))
  } catch {
    return Promise.reject(new SymbolWorkerError())
  }

  return new Promise((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      signal.removeEventListener("abort", abort)
      worker.removeAllListeners()
    }
    const settle = async (
      result: ({ ok: true } & SymbolWorkerResult) | { ok: false; error: Error },
    ) => {
      if (settled) return
      settled = true
      cleanup()
      try {
        await worker.terminate()
      } catch {
        reject(new SymbolWorkerError())
        return
      }
      if (result.ok) resolve(result)
      else reject(result.error)
    }
    const abort = () => {
      void settle({ ok: false, error: cancelled() })
    }
    worker.on("message", (message: unknown) => {
      const response = SymbolWorkerResponseSchema.safeParse(message)
      if (!response.success || !response.data.ok) {
        void settle({ ok: false, error: new SymbolWorkerError() })
        return
      }
      void settle({
        ok: true,
        state: response.data.state,
        facts: response.data.facts,
      })
    })
    worker.once("error", () => void settle({ ok: false, error: new SymbolWorkerError() }))
    worker.once("exit", () => {
      if (!settled) void settle({ ok: false, error: new SymbolWorkerError() })
    })
    signal.addEventListener("abort", abort, { once: true })
    if (signal.aborted) {
      abort()
      return
    }
    try {
      worker.postMessage(request)
    } catch {
      void settle({ ok: false, error: new SymbolWorkerError() })
    }
  })
}

import { Worker } from "node:worker_threads"
import { workerURL } from "../../worker-url.ts"
import type { CallerGraph } from "../caller-contract.ts"
import type {
  SymbolWorkerBatchRequest,
  SymbolWorkerRequest,
  CallerWorkerRequest,
} from "./worker-protocol.ts"
import {
  CallerWorkerResponseSchema,
  SymbolWorkerBatchResponseSchema,
  SymbolWorkerResponseSchema,
} from "./worker-protocol.ts"
import type { SymbolWorkerResult } from "./worker/index.ts"
import type { SymbolWorkerBatchResult } from "./worker-protocol.ts"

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
  return runOwnedSymbolWorker(request, signal, options, (message) => {
    const response = SymbolWorkerResponseSchema.safeParse(message)
    return response.success && response.data.ok
      ? {
          state: response.data.state,
          facts: response.data.facts,
          ...(response.data.lexicalSpans ? { lexicalSpans: response.data.lexicalSpans } : {}),
          ...(response.data.exportSyntaxIncomplete ? { exportSyntaxIncomplete: true } : {}),
        }
      : undefined
  })
}

export function runSymbolWorkerBatch(
  request: SymbolWorkerBatchRequest,
  signal: AbortSignal,
  options: { workerFactory?: () => Worker } = {},
): Promise<SymbolWorkerBatchResult[]> {
  return runOwnedSymbolWorker(request, signal, options, (message) => {
    const response = SymbolWorkerBatchResponseSchema.safeParse(message)
    return response.success && response.data.ok ? response.data.results : undefined
  })
}

/** Run caller analysis in the owned parser worker so web-tree-sitter never loads in the server. */
export function runCallerWorker(
  input: Omit<CallerWorkerRequest, "kind">,
  signal: AbortSignal,
  options: { workerFactory?: () => Worker } = {},
): Promise<CallerGraph> {
  const request: CallerWorkerRequest = { kind: "callers", ...input }
  return runOwnedSymbolWorker(request, signal, options, (message) => {
    const response = CallerWorkerResponseSchema.safeParse(message)
    return response.success && response.data.ok ? response.data.graph : undefined
  })
}

function runOwnedSymbolWorker<Result>(
  request: SymbolWorkerRequest | SymbolWorkerBatchRequest | CallerWorkerRequest,
  signal: AbortSignal,
  options: { workerFactory?: () => Worker },
  decode: (message: unknown) => Result | undefined,
): Promise<Result> {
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
    const settle = async (result: { ok: true; value: Result } | { ok: false; error: Error }) => {
      if (settled) return
      settled = true
      cleanup()
      try {
        await worker.terminate()
      } catch {
        reject(new SymbolWorkerError())
        return
      }
      if (result.ok) resolve(result.value)
      else reject(result.error)
    }
    const abort = () => {
      void settle({ ok: false, error: cancelled() })
    }
    worker.on("message", (message: unknown) => {
      let value: Result | undefined
      try {
        value = decode(message)
      } catch {
        value = undefined
      }
      if (value === undefined) {
        void settle({ ok: false, error: new SymbolWorkerError() })
        return
      }
      void settle({ ok: true, value })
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

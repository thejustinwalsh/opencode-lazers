import { Worker } from "node:worker_threads"
import { workerURL } from "../../../worker-url.ts"
import type {
  TypeScriptReviewWorkerMessage,
  TypeScriptReviewWorkerRequest,
  TypeScriptReviewWorkerResponse,
} from "./language-service-worker.ts"

const WORKER_TIMEOUT_MS = 60_000

class TypeScriptLanguageServiceError extends Error {
  constructor(readonly code: "worker-failed" | "worker-timeout") {
    super(code)
    this.name = "TypeScriptLanguageServiceError"
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function isWorkerMessage(value: unknown): value is TypeScriptReviewWorkerMessage {
  if (!record(value) || value.id !== 1) return false
  if (value.ok === false) return true
  return value.ok === true && record(value.result)
}

function cancelled(): DOMException {
  return new DOMException("TypeScript language-service analysis was cancelled", "AbortError")
}

export function runTypeScriptReviewWorker(
  request: TypeScriptReviewWorkerRequest,
  signal: AbortSignal,
  options: { workerFactory?: () => Worker } = {},
): Promise<TypeScriptReviewWorkerResponse> {
  if (signal.aborted) return Promise.reject(cancelled())
  let worker: Worker
  try {
    const bundled = !new URL(import.meta.url).pathname.endsWith(".ts")
    const path = bundled ? "./code-review-typescript-worker" : "./language-service-worker"
    worker = options.workerFactory?.() ?? new Worker(workerURL(path, import.meta.url))
  } catch {
    return Promise.reject(new TypeScriptLanguageServiceError("worker-failed"))
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", abort)
      worker.removeAllListeners()
    }
    const settle = async (
      result: { response: TypeScriptReviewWorkerResponse } | { error: Error },
    ) => {
      if (settled) return
      settled = true
      cleanup()
      try {
        await worker.terminate()
      } catch {
        reject(new TypeScriptLanguageServiceError("worker-failed"))
        return
      }
      if ("error" in result) reject(result.error)
      else resolve(result.response)
    }
    const abort = () => {
      void settle({ error: cancelled() })
    }
    const timer = setTimeout(
      () => void settle({ error: new TypeScriptLanguageServiceError("worker-timeout") }),
      WORKER_TIMEOUT_MS,
    )
    const finish = (result: { response: TypeScriptReviewWorkerResponse } | { error: Error }) => {
      clearTimeout(timer)
      void settle(result)
    }
    worker.on("message", (message: unknown) => {
      if (!isWorkerMessage(message)) {
        finish({ error: new TypeScriptLanguageServiceError("worker-failed") })
        return
      }
      if (!("ok" in message) || message.ok === false) {
        finish({ error: new TypeScriptLanguageServiceError("worker-failed") })
        return
      }
      finish({ response: message.result })
    })
    worker.once("error", () =>
      finish({ error: new TypeScriptLanguageServiceError("worker-failed") }),
    )
    worker.once("exit", () => {
      if (!settled) finish({ error: new TypeScriptLanguageServiceError("worker-failed") })
    })
    signal.addEventListener("abort", abort, { once: true })
    if (signal.aborted) {
      abort()
      return
    }
    try {
      worker.postMessage({ id: 1, request } satisfies TypeScriptReviewWorkerMessage)
    } catch {
      finish({ error: new TypeScriptLanguageServiceError("worker-failed") })
    }
  })
}

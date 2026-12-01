import { Worker } from "node:worker_threads"
import { workerURL } from "../worker-url.ts"
import type { ModelDecisionReader } from "./decision-contract.ts"
import type { PriceInputs } from "./price-state.ts"
import type { DecisionViewCall, DecisionViewResult } from "./decision-view-build.ts"
import type { CandidateFinish, CandidateRow } from "./candidate-store.ts"
import type {
  DecisionWorkerMethod,
  WorkerRequest,
  WorkerResponse,
} from "./decision-worker-protocol.ts"

export type ThreadedDecisionWorkerOptions = {
  path: string
  /** The OpenCode-owned price inputs; the worker reads all evidence itself. */
  readPriceInputs(signal?: AbortSignal, projectDirectory?: string): Promise<PriceInputs>
  workerURL?: URL
  /** How often the worker re-checks a recently read snapshot; tests shorten it. */
  warmIntervalMs?: number
}

export type ThreadedDecisionWorker = {
  /** A reader for one project of this database; all readers share the worker thread. */
  reader(projectDirectory: string): ModelDecisionReader
  /** A stored view's rows for one project (`decision-view.ts`), computed on the worker. */
  view(
    projectDirectory: string,
    call: DecisionViewCall,
    signal?: AbortSignal,
  ): Promise<DecisionViewResult>
  /**
   * A project's candidate build (`candidate-store.ts`), parsed and built on the worker. The changed
   * rows arrive in pages, each handed to `onPage` as its message is received (a throw fails the
   * build); the result is the rest of the build, or null when the stored set is the latest.
   */
  candidates(
    projectDirectory: string,
    onPage: (rows: CandidateRow[]) => void,
    signal?: AbortSignal,
  ): Promise<CandidateFinish | null>
  close(): void
}

type Pending = {
  resolve(value: never): void
  reject(error: Error): void
  controller: AbortController
  onPage?: (rows: never) => void
}

/**
 * Decision reads run on a worker thread so ledger capture and projection never occupy the
 * OpenCode service event loop. One worker serves every project of a database; it owns the
 * snapshot caches, and this proxy only posts requests and awaits results.
 */
export function createThreadedDecisionWorker(
  options: ThreadedDecisionWorkerOptions,
): ThreadedDecisionWorker {
  let worker: Worker | undefined
  let nextID = 0
  let closed = false
  const pending = new Map<number, Pending>()

  const failAll = (error: Error) => {
    for (const [id, entry] of pending) {
      pending.delete(id)
      entry.controller.abort(error)
      entry.reject(error)
    }
  }

  const acquire = () => {
    if (closed) throw new Error("Model decision reader is closed")
    if (worker) return worker
    const created = new Worker(
      options.workerURL ?? workerURL("./decision-worker", import.meta.url),
      {
        workerData: {
          path: options.path,
          ...(options.warmIntervalMs === undefined
            ? {}
            : { warmIntervalMs: options.warmIntervalMs }),
        },
      },
    )
    created.unref()
    worker = created
    const reply = (message: WorkerRequest) => created.postMessage(message)
    created.on("message", (message: WorkerResponse) => {
      if (message.type === "price") {
        options
          .readPriceInputs(pending.get(message.callID)?.controller.signal, message.projectDirectory)
          .then(
            (inputs) => reply({ type: "price", requestID: message.requestID, inputs }),
            (error: unknown) =>
              reply({
                type: "price",
                requestID: message.requestID,
                error: error instanceof Error ? error.message : String(error),
              }),
          )
        return
      }
      const entry = pending.get(message.id)
      if (!entry) return
      if (message.type === "page") {
        try {
          entry.onPage?.(message.rows as never)
        } catch (error) {
          pending.delete(message.id)
          const failure = error instanceof Error ? error : new Error(String(error))
          entry.controller.abort(failure)
          reply({ type: "abort", id: message.id, reason: failure.message })
          entry.reject(failure)
        }
        return
      }
      pending.delete(message.id)
      if (message.type === "result") entry.resolve(message.value as never)
      else entry.reject(new Error(message.message))
    })
    const dead = (error: Error) => {
      if (worker === created) worker = undefined
      failAll(error)
    }
    created.on("error", (error) => dead(error instanceof Error ? error : new Error(String(error))))
    created.on("exit", (code) => dead(new Error(`Model decision worker exited with code ${code}`)))
    return created
  }

  const call = <T>(
    projectDirectory: string,
    method: DecisionWorkerMethod,
    input: unknown,
    signal?: AbortSignal,
    onPage?: (rows: never) => void,
  ) => {
    signal?.throwIfAborted()
    const target = acquire()
    const id = ++nextID
    return new Promise<T>((resolve, reject) => {
      const controller = new AbortController()
      const onAbort = () => {
        if (!pending.delete(id)) return
        controller.abort(signal?.reason)
        target.postMessage({
          type: "abort",
          id,
          reason: String(signal?.reason ?? "aborted"),
        } satisfies WorkerRequest)
        reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new Error("Model decision read aborted"),
        )
      }
      // The caller's signal outlives the call; a settled call leaves nothing on it.
      const settled = () => signal?.removeEventListener("abort", onAbort)
      pending.set(id, {
        resolve: (value) => {
          settled()
          resolve(value)
        },
        reject: (error) => {
          settled()
          reject(error)
        },
        controller,
        ...(onPage ? { onPage } : {}),
      })
      signal?.addEventListener("abort", onAbort, { once: true })
      try {
        target.postMessage({
          type: "call",
          id,
          projectDirectory,
          method,
          input,
        } satisfies WorkerRequest)
      } catch (error) {
        pending.delete(id)
        settled()
        reject(error)
      }
    })
  }

  return {
    reader: (projectDirectory) => ({
      overview: (input, opts) => call(projectDirectory, "overview", input, opts?.signal),
      rows: (input, opts) => call(projectDirectory, "rows", input, opts?.signal),
    }),
    view: (projectDirectory, input, signal) => call(projectDirectory, "view", input, signal),
    candidates: (projectDirectory, onPage, signal) =>
      call(projectDirectory, "candidates", null, signal, onPage as (rows: never) => void),
    close() {
      if (closed) return
      closed = true
      failAll(new Error("Model decision reader is closed"))
      const target = worker
      worker = undefined
      if (target) {
        target.postMessage({ type: "close" } satisfies WorkerRequest)
        void target.terminate()
      }
    },
  }
}

/** A single-project reader on its own worker; tests and one-off readers use it. */
export function createThreadedDecisionReader(
  options: ThreadedDecisionWorkerOptions & { projectDirectory: string },
): ModelDecisionReader & { close(): void } {
  const worker = createThreadedDecisionWorker(options)
  return { ...worker.reader(options.projectDirectory), close: () => worker.close() }
}

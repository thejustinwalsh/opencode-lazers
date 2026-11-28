// Pierre's highlight workers for the Review panel. The fork ships a portable worker: one ES module
// with no static imports, inlined here as text and started from a blob URL, so the single-file
// plugin bundle needs no second asset. Languages and the theme resolve on the main thread and are
// sent to the workers. If the host refuses the worker, Pierre highlights on the main thread.
import { getOrCreateWorkerPoolSingleton, terminateWorkerPoolSingleton } from "@pierre/diffs/worker"
import type { WorkerPoolManager } from "@pierre/diffs/worker"
import workerSource from "@pierre/diffs/worker/worker-portable.js?raw"
import { HOST_SYNTAX_THEME, registerHostSyntaxTheme } from "./theme.ts"
import { createHighlighterRecovery } from "../loading/highlighter-recovery.ts"

let url: string | undefined
const recovery = createHighlighterRecovery<WorkerPoolManager>(
  (onFailure) => {
    if (typeof Worker !== "function" || typeof Blob !== "function") return undefined
    try {
      url ??= URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }))
      const source = url
      return getOrCreateWorkerPoolSingleton({
        poolOptions: {
          workerFactory: () =>
            new Worker(source, { type: "module", name: "lazers-review-highlight" }),
          onWorkerError: (event) => {
            event.preventDefault()
            queueMicrotask(onFailure)
          },
        },
        highlighterOptions: {
          theme: { dark: HOST_SYNTAX_THEME, light: HOST_SYNTAX_THEME },
          preferredHighlighter: "shiki-js",
          langs: [],
        },
      })
    } catch {
      if (url) URL.revokeObjectURL(url)
      url = undefined
      return undefined
    }
  },
  () => {
    terminateWorkerPoolSingleton()
    if (url) URL.revokeObjectURL(url)
    url = undefined
  },
)

/** The shared pool, with a readable main-thread fallback and retry after worker failure. */
export function acquireHighlighter() {
  registerHostSyntaxTheme()
  return recovery.acquire()
}

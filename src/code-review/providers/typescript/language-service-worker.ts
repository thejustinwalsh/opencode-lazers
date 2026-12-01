import { parentPort } from "node:worker_threads"
import { analyzeTypeScriptReviewWorker } from "./language-service-analysis.ts"
import type { TypeScriptReviewWorkerMessage } from "./language-service-protocol.ts"

export type {
  TypeScriptReviewWorkerMessage,
  TypeScriptReviewWorkerRequest,
  TypeScriptReviewWorkerResponse,
} from "./language-service-protocol.ts"

if (!parentPort) throw new Error("TypeScript language-service analysis requires an owned worker")

parentPort.once("message", (message: TypeScriptReviewWorkerMessage) => {
  if (!("request" in message)) {
    parentPort!.postMessage({ id: message.id, ok: false } satisfies TypeScriptReviewWorkerMessage)
    parentPort!.close()
    return
  }
  try {
    const result = analyzeTypeScriptReviewWorker(message.request)
    parentPort!.postMessage({
      id: message.id,
      ok: true,
      result,
    } satisfies TypeScriptReviewWorkerMessage)
  } catch {
    // Compiler exceptions may include captured source text; only a typed failure crosses IPC.
    parentPort!.postMessage({ id: message.id, ok: false } satisfies TypeScriptReviewWorkerMessage)
  }
  parentPort!.close()
})

import { expect, test } from "bun:test"
import { getEventListeners } from "node:events"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { createThreadedDecisionWorker } from "./decision-worker-client.ts"
import type { PriceInputs } from "./price-state.ts"

/** A real worker thread that answers each call as its input asks. */
const SCRIPT = `
const { parentPort } = require("node:worker_threads")
parentPort.on("message", (message) => {
  if (message.type !== "call") return
  if (message.method === "candidates") {
    parentPort.postMessage({ type: "page", id: message.id, rows: [] })
    return
  }
  const { routed } = message.input
  if (routed === "fail") parentPort.postMessage({ type: "error", id: message.id, message: "failed" })
  else if (routed === "price") parentPort.postMessage({ type: "price", requestID: 1, callID: message.id })
  else parentPort.postMessage({ type: "result", id: message.id, value: { bytes: new Uint8Array(1024 * 1024) } })
})
`

function fixture(readPriceInputs: (signal?: AbortSignal) => Promise<PriceInputs>) {
  const directory = mkdtempSync(join(tmpdir(), "lz-decision-lifetime-"))
  const script = join(directory, "worker.cjs")
  writeFileSync(script, SCRIPT)
  const worker = createThreadedDecisionWorker({
    path: join(directory, "unused.db"),
    readPriceInputs,
    workerURL: pathToFileURL(script),
  })
  return {
    worker,
    close() {
      worker.close()
      rmSync(directory, { recursive: true, force: true })
    },
  }
}
const never = () => new Promise<PriceInputs>(() => {})
/** Awaited directly: under Bun 1.4.4 `expect().rejects` on this unref'd worker's reply hung. */
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => "resolved",
    (error: Error) => error.message,
  )
const call = (routed: string) => ({ routed }) as never

test("a settled decision call leaves no listener, and its result is collectible", async () => {
  const { worker, close } = fixture(never)
  const controller = new AbortController()
  const { signal } = controller
  try {
    const read = async () => new WeakRef(await worker.view("/p", call("ok"), signal))
    const results = [await read(), await read(), await read()]
    expect(getEventListeners(signal, "abort").length).toBe(0)
    expect(await failure(worker.view("/p", call("fail"), signal))).toBe("failed")
    expect(getEventListeners(signal, "abort").length).toBe(0)
    const refused = worker.candidates(
      "/p",
      () => {
        throw new Error("page refused")
      },
      signal,
    )
    expect(await failure(refused)).toBe("page refused")
    expect(getEventListeners(signal, "abort").length).toBe(0)
    for (let round = 0; round < 10; round++) {
      await Bun.sleep(10)
      Bun.gc(true)
    }
    expect(results.filter((ref) => ref.deref()).length).toBe(0)
    expect(signal.aborted).toBe(false)
  } finally {
    close()
  }
})

test("a call that cannot be posted is not kept pending", async () => {
  const { worker, close } = fixture(never)
  const { signal } = new AbortController()
  try {
    const unposted = worker.view("/p", { routed: () => {} } as never, signal)
    expect(await failure(unposted)).not.toBe("resolved")
    expect(getEventListeners(signal, "abort").length).toBe(0)
  } finally {
    close()
  }
})

test("closing the reader cancels the price read of its unanswered call", async () => {
  let price!: (signal: AbortSignal | undefined) => void
  const asked = new Promise<AbortSignal | undefined>((resolve) => {
    price = resolve
  })
  const { worker, close } = fixture((signal) => {
    price(signal)
    return never()
  })
  const { signal } = new AbortController()
  const pending = worker.view("/p", call("price"), signal)
  pending.catch(() => {})
  try {
    const priceSignal = await asked
    expect(priceSignal?.aborted).toBe(false)
    worker.close()
    expect(await failure(pending)).toMatch(/closed/)
    expect(priceSignal?.aborted).toBe(true)
    expect(getEventListeners(signal, "abort").length).toBe(0)
  } finally {
    close()
  }
})

import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Worker } from "node:worker_threads"

// Executed in the clean consumer: neither imports nor WASM resolve from the checkout.
const root = await mkdtemp(join(tmpdir(), "lazers-installed-fallow-"))
const worker = new Worker(
  new URL("./node_modules/opencode-lazers/dist/fallow-worker.js", import.meta.url),
)
let nextID = 0
type WorkerResponse = {
  id?: number
  ok?: boolean
  report?: unknown
  envelope?: ArrayBuffer
  fallback?: string
  error?: { code: string; message: string }
}

async function request<Report>(kind: string, threads: "on" | "off"): Promise<Report> {
  const id = ++nextID
  const response = await new Promise<WorkerResponse>((resolve, reject) => {
    const message = (value: WorkerResponse) => {
      if (value.id !== id) return
      cleanup()
      resolve(value)
    }
    const cleanup = () => {
      worker.off("message", message)
      worker.off("error", failed)
      worker.off("exit", exited)
    }
    const failed = (error: Error) => {
      cleanup()
      reject(error)
    }
    const exited = (code: number) => failed(new Error(`Installed Fallow worker exited: ${code}`))
    worker.on("message", message)
    worker.once("error", failed)
    worker.once("exit", exited)
    worker.postMessage({ id, root, kind, threads, files: ["value.ts"], cache: false })
  })
  assert.equal(response.ok, true, JSON.stringify(response.error))
  assert.equal(response.fallback, undefined, "Installed threaded Fallow must not fall back")
  const envelope = response.envelope
    ? JSON.parse(new TextDecoder().decode(response.envelope))
    : response
  assert.equal(envelope.error, undefined, JSON.stringify(envelope.error))
  return envelope.report as Report
}

try {
  await writeFile(
    join(root, "value.ts"),
    [
      "export function calculate(value: number) {",
      ...Array.from({ length: 25 }, (_, n) => `if (value === ${n}) return value + ${n + 1}`),
      "return value - 1",
      "}",
    ].join("\n"),
  )
  for (const threads of ["off", "on"] as const) {
    const complexity = await request<{ functions: Array<{ name: string }> }>("complexity", threads)
    assert.ok(complexity.functions.some((fn) => fn.name === "calculate"))
  }
  const mutation = await request<{
    files: Array<{ path: string; mutants: unknown[]; code: string }>
  }>("mutate", "on")
  const file = mutation.files.find((file) => file.path === "value.ts")
  assert.ok(file && file.mutants.length > 0, "Installed Fallow must produce mutation sites")
  assert.ok(file.code.includes("__fallow_m"), "Installed Fallow must instrument source")
  console.log("Installed Fallow single/threaded analysis and test-quality mutation probes passed")
} finally {
  await worker.terminate()
  await rm(root, { recursive: true, force: true })
}

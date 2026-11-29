import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import type { PriceInputs } from "../models/price-state.ts"
import { workerTaskEffort } from "./effort-worker-client.ts"

test("price inputs that arrive after the last release start no worker thread", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lz-effort-lifetime-"))
  const started = join(directory, "started")
  const script = join(directory, "worker.cjs")
  writeFileSync(
    script,
    `require("node:fs").writeFileSync(${JSON.stringify(started)}, "")
     require("node:worker_threads").parentPort.on("message", () => {})\n`,
  )
  let arrive!: (inputs: PriceInputs) => void
  const effort = workerTaskEffort({
    path: join(directory, "unused.db"),
    projectDirectory: directory,
    projectID: "project",
    readPriceInputs: () =>
      new Promise((resolve) => {
        arrive = resolve
      }),
    workerURL: pathToFileURL(script),
  })
  const caller = new AbortController()
  // The Trajectory reads the detail under its own request's signal, which outlives the core.
  const late = effort.detail("task", caller.signal).then(
    () => "answered",
    (error: Error) => error.message,
  )
  try {
    effort.release()
    arrive({} as PriceInputs)
    expect(await Promise.race([late, Bun.sleep(1_000).then(() => "pending")])).toMatch(/closed/)
    await Bun.sleep(200)
    expect(existsSync(started)).toBe(false)
  } finally {
    caller.abort()
    await late
    rmSync(directory, { recursive: true, force: true })
  }
})

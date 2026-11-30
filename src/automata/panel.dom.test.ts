import { afterAll, expect, test } from "bun:test"
import { Window } from "happy-dom"
import { mkdir, rm } from "node:fs/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "vite"
import solid from "vite-plugin-solid"
import { readerPool } from "../streams/pool.ts"
import { createStreamsService } from "../streams/rpc.ts"
import { automataFixture } from "./automata.fixture.ts"

const dom = new Window({ url: "http://localhost/" })
const previous = new Map<string, PropertyDescriptor | undefined>()
for (const name of ["window", "document", "HTMLElement", "Node", "Element", "Event"] as const) {
  previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
  Object.defineProperty(globalThis, name, {
    configurable: true,
    enumerable: true,
    writable: true,
    value: (dom as unknown as Record<string, unknown>)[name],
  })
}
const outputDirectory = fileURLToPath(
  new URL("../../node_modules/.cache/automata-panel-dom-test", import.meta.url),
)
await rm(outputDirectory, { recursive: true, force: true })
await mkdir(outputDirectory, { recursive: true })
await build({
  configFile: false,
  logLevel: "silent",
  resolve: { conditions: ["browser", "development", "module"] },
  plugins: [solid()],
  define: { "process.env.NODE_ENV": JSON.stringify("test") },
  build: {
    outDir: outputDirectory,
    emptyOutDir: true,
    minify: false,
    lib: {
      entry: fileURLToPath(new URL("../fixtures/automata-panel-entry.tsx", import.meta.url)),
      formats: ["es"],
      fileName: "entry",
    },
    rolldownOptions: { output: { codeSplitting: false } },
  },
})
const { mountAutomata } = (await import(
  pathToFileURL(`${outputDirectory}/entry.js`).href
)) as typeof import("../fixtures/automata-panel-entry.tsx")

// The panel over the real stream service, store and commands; only OpenCode's sessions are scripted.
const f = automataFixture()
f.clock.now = Date.now()
const pool = readerPool(f.path, { workers: 1 })
const view: { mounted?: ReturnType<typeof mountAutomata> } = {}
const streams = createStreamsService({
  pool,
  changed: (stream, seq) => view.mounted?.streamChanged(stream, seq),
  context: {
    projectID: "prj",
    projectDirectory: f.project,
    projectIds: (id) => [id],
    assertRead: async () => {},
  },
})
const opened: string[] = []
const container = dom.document.createElement("div")
dom.document.body.append(container)
view.mounted = mountAutomata(container as unknown as HTMLElement, {
  project: { canonical: f.project, id: "prj" },
  rpc: {
    "lazers.streams": streams as never,
    "lz.automata": {
      save: (input: Parameters<typeof f.operations.save>[0]) => f.operations.save(input),
      setState: f.operations.setState as never,
      run: f.operations.run as never,
      stop: ({ runID }: { runID: string }) => f.operations.stop(runID),
      discardLocation: ({ runID }: { runID: string }) => f.operations.discardLocation(runID),
    } as never,
  },
  openTask: (target) => opened.push(target.taskID),
})
afterAll(async () => {
  view.mounted!.dispose()
  streams.dispose()
  await pool.close()
  f.close()
  for (const [name, descriptor] of previous) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else delete (globalThis as Record<string, unknown>)[name]
  }
  dom.happyDOM.abort()
})

const shown = () => container.textContent?.replace(/\s+/g, " ") ?? ""
async function until(what: () => unknown, label: string) {
  const deadline = Date.now() + 15_000
  for (;;) {
    const found = what()
    if (found) return found
    if (Date.now() > deadline) throw new Error(`${label} never showed: ${shown()}`)
    await Bun.sleep(10)
  }
}
const button = (label: string) =>
  [...container.querySelectorAll("button")].find(
    (element) =>
      element.getAttribute("aria-label") === label || element.textContent?.trim() === label,
  ) as unknown as HTMLButtonElement | undefined
const click = async (label: string) =>
  ((await until(() => button(label), label)) as HTMLButtonElement).click()
const fill = (label: string, value: string) => {
  const field = container.querySelector(`[aria-label="${label}"]`) as unknown as HTMLInputElement
  field.value = value
  field.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event)
}

test("an Automata is created, run, read and recovered from the panel", async () => {
  await until(() => shown().includes("run a prompt on a schedule"), "the empty state")
  await click("New Automata")
  await until(() => button("Create"), "the editor")
  expect(shown()).toContain("Next:")
  ;(button("Create") as HTMLButtonElement)
    .closest("form")!
    .dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event)
  await until(() => shown().includes("Name it."), "the name issue")
  fill("Name", "Dependency watch")
  fill("Prompt", "Check for outdated dependencies.")
  ;(button("Create") as HTMLButtonElement)
    .closest("form")!
    .dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event)
  await until(() => shown().includes("Dependency watch"), "the new Automata")
  await until(() => shown().includes("Daily at 09:00"), "its schedule")
  await until(() => shown().includes("No runs yet"), "its empty history")

  await click("Run now")
  const id = f.repository.read((db) =>
    db.query<{ id: string }, []>("SELECT id FROM automata").get(),
  )!.id
  await until(() => f.runs(id).length === 1, "the claimed run")
  await f.engine.tick()
  await until(() => shown().includes("Running") && button("Stop"), "the running run")

  const run = f.runs(id)[0]!
  f.store.saveArtifact({
    run,
    sessionID: run.session_id,
    name: "report.md",
    mediaType: "text/markdown",
    content: new TextEncoder().encode("# Two outdated packages"),
    expectedRevision: 0,
    now: Date.now(),
  })
  await until(() => shown().includes("report.md"), "the artifact")
  f.host.finish(run.session_id, "succeeded", "Two packages are outdated.")
  await f.engine.tick()
  await until(() => shown().includes("Finished"), "the finished run")
  const row = () =>
    container.querySelector(".lz-automata-run") as unknown as HTMLButtonElement | null
  row()!.click()
  await until(() => shown().includes("Two packages are outdated."), "the report")
  const artifact = [...container.querySelectorAll(".lz-automata-detail .lazers-kit-row")].find(
    (element) => element.textContent?.includes("report.md"),
  ) as unknown as HTMLButtonElement
  artifact.click()
  await until(() => shown().includes("# Two outdated packages"), "the artifact's text")

  // Another run starts and fails: the open report stays open and the same element.
  const report = container.querySelector(".lz-automata-report")
  await click("Run now")
  await until(() => f.runs(id).length === 2, "the second run")
  await f.engine.tick()
  const second = f.runs(id)[0]!
  f.host.finish(second.session_id, "failed")
  f.host.sessions.get(second.session_id)!.failure = "No credentials for anthropic"
  await f.engine.tick()
  await until(() => shown().includes("No credentials for anthropic"), "the failure")
  expect(shown()).toContain("Two packages are outdated.")
  expect(container.querySelector(".lz-automata-report")).toBe(report)
  await click("Run again")
  await until(() => f.runs(id).length === 3, "the retry")
  expect(f.runs(id)[0]).toMatchObject({ trigger: "retry", retry_of: second.id })
  await f.engine.tick()
  await click("Stop")
  await until(() => f.runs(id)[0]!.state === "cancelled", "the stopped run")
  await until(() => shown().includes("Stopped"), "the stopped row")
}, 60_000)

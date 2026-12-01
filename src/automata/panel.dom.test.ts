import { afterAll, expect, test } from "bun:test"
import { Window } from "happy-dom"
import { mkdir, rm } from "node:fs/promises"
import { readFile } from "node:fs/promises"
import { dirname } from "node:path"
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
const { mountAutomata, navigate } = (await import(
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
const actions: unknown[][] = []
let failAction: "materialize" | "reveal" | "launch" | "copy" | undefined
let materializations = 0
let completedMaterializations = 0
let lastMaterialization: unknown
let holdMaterialize: (() => void) | undefined
let materializeWaiting = false
const container = dom.document.createElement("div")
dom.document.body.append(container)
view.mounted = mountAutomata(container as unknown as HTMLElement, {
  project: { canonical: f.project, id: "prj" },
  local: true,
  desktop: {
    os: "macos",
    zoom: () => 1,
    installed: async (app) => ["Visual Studio Code", "Terminal"].includes(app),
    launch: async (path, app) => {
      if (failAction === "launch") throw new Error("launch probe")
      actions.push(["launch", path, app])
    },
    reveal: async (path) => {
      if (failAction === "reveal") return false
      actions.push(["reveal", path])
      return true
    },
    pick: async () => [],
  },
  copy: async (path) => {
    if (failAction === "copy") throw new Error("copy probe")
    actions.push(["copy", path])
  },
  rpc: {
    "lazers.streams": streams as never,
    "lz.automata": {
      save: (input: Parameters<typeof f.operations.save>[0]) => f.operations.save(input),
      setState: f.operations.setState as never,
      run: f.operations.run as never,
      stop: ({ runID }: { runID: string }) => f.operations.stop(runID),
      discardLocation: ({ runID }: { runID: string }) => f.operations.discardLocation(runID),
      materialize: async (input: Parameters<typeof f.operations.materialize>[0]) => {
        materializations++
        lastMaterialization = { input, failAction }
        const actionFailure = failAction
        try {
          if (holdMaterialize)
            await new Promise<void>((resolve) => {
              materializeWaiting = true
              holdMaterialize = resolve
            })
          if (actionFailure === "materialize")
            return { ok: false, code: "NOT_FOUND", message: "materialize probe" }
          return await f.operations.materialize(input)
        } finally {
          completedMaterializations++
        }
      },
    } as never,
  },
  openTask: (target) => opened.push(target.taskID),
  openPlanning: (id) => opened.push(id),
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
  const savedArtifact = await f.store.saveArtifact({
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
  expect(button("Save file")).toBeUndefined()
  await click("Open in")
  expect(button("Finder")).toBeDefined()
  await until(() => button("Visual Studio Code") && button("Terminal"), "installed apps")
  expect(button("Cursor")).toBeUndefined()
  await click("Finder")
  await until(() => actions.length === 1, "reveal")
  const path = String(actions[0]![1])
  expect(await readFile(path, "utf8")).toBe("# Two outdated packages")
  for (const label of ["Visual Studio Code", "Terminal", "Copy path"]) {
    await click("Open in")
    await click(label)
    await until(
      () => actions.length === ["Visual Studio Code", "Terminal", "Copy path"].indexOf(label) + 2,
      label,
    )
  }
  expect(actions).toEqual([
    ["reveal", path],
    ["launch", path, "Visual Studio Code"],
    ["launch", dirname(path), "Terminal"],
    ["copy", path],
  ])
  if ("conflict" in savedArtifact) throw new Error("conflict")
  await f.store.saveArtifact({
    run,
    sessionID: run.session_id,
    name: "report.md",
    mediaType: "text/markdown",
    content: new TextEncoder().encode("# New revision"),
    expectedRevision: 1,
    now: Date.now(),
  })
  await until(() => button("Revision 2"), "new revision")
  await click("Revision 2")
  const oldRevision = (await until(
    () =>
      [...container.querySelectorAll("button")].find((item) =>
        item.textContent?.includes("Revision 1 ·"),
      ),
    "revision 1",
  )) as unknown as HTMLButtonElement
  oldRevision.click()
  await until(() => button("Revision 1"), "selected old revision")
  await click("Open in")
  await click("Finder")
  await until(() => actions.length === 5, "old revision reveal")
  expect(actions[4]).toEqual(["reveal", path])
  holdMaterialize = () => {}
  materializeWaiting = false
  await click("Open in")
  await click("Finder")
  await until(() => materializeWaiting, "pending old revision")
  await click("Revision 1")
  const newRevision = (await until(
    () =>
      [...container.querySelectorAll("button")].find((item) =>
        item.textContent?.includes("Revision 2 ·"),
      ),
    "revision 2",
  )) as unknown as HTMLButtonElement
  newRevision.click()
  holdMaterialize!()
  holdMaterialize = undefined
  await until(() => button("Revision 2"), "changed revision")
  await Bun.sleep(100)
  expect(actions).toHaveLength(5)
  await click("Revision 2")
  ;(
    (await until(
      () =>
        [...container.querySelectorAll("button")].find((item) =>
          item.textContent?.includes("Revision 1 ·"),
        ),
      "revision 1 again",
    )) as unknown as HTMLButtonElement
  ).click()
  holdMaterialize = () => {}
  materializeWaiting = false
  await click("Open in")
  await click("Finder")
  await until(() => materializeWaiting, "pending materialization")
  view.mounted!.setLocal(false)
  holdMaterialize!()
  holdMaterialize = undefined
  await until(() => shown().includes("Remote artifact") && button("Download"), "remote artifact")
  await Bun.sleep(100)
  expect(actions).toHaveLength(5)
  expect(button("Open in")).toBeUndefined()
  const originalCreate = URL.createObjectURL
  const originalRevoke = URL.revokeObjectURL
  let downloaded: Blob | undefined
  URL.createObjectURL = (blob) => {
    downloaded = blob as Blob
    return "blob:automata-test"
  }
  URL.revokeObjectURL = () => {}
  try {
    await click("Download")
    await until(() => downloaded, "remote download")
    expect(await downloaded!.text()).toBe("# Two outdated packages")
    expect(actions).toHaveLength(5)
  } finally {
    URL.createObjectURL = originalCreate
    URL.revokeObjectURL = originalRevoke
  }
  const webContainer = dom.document.createElement("div")
  dom.document.body.append(webContainer)
  const web = mountAutomata(webContainer as unknown as HTMLElement, {
    project: { canonical: f.project, id: "prj" },
    selected: id,
    local: true,
    rpc: { "lazers.streams": streams as never },
  })
  try {
    const webArtifact = (await until(
      () =>
        [...webContainer.querySelectorAll(".lazers-kit-row")].find((element) =>
          element.textContent?.includes("report.md"),
        ),
      "web artifact",
    )) as unknown as HTMLButtonElement
    webArtifact.click()
    await until(
      () =>
        [...webContainer.querySelectorAll("button")].some(
          (element) => element.textContent?.trim() === "Download",
        ),
      "web download",
    )
    expect(webContainer.textContent).not.toContain("Remote artifact")
    expect(webContainer.textContent).not.toContain("Open in")
  } finally {
    web.dispose()
    webContainer.remove()
  }
  view.mounted!.setLocal(true)

  // What the run produced opens from it: its task, its plan and its draft plan.
  f.repository.atomic((db) => {
    db.query(
      "INSERT INTO planning_plannings VALUES('draft-1','prj',?,?,NULL,'Upgrade drafts','drafted',1,1,1,NULL)",
    ).run(f.project, run.session_id)
  })
  const draft = (await until(
    () =>
      [...container.querySelectorAll(".lz-automata-run-detail .lazers-kit-row")].find((element) =>
        element.textContent?.includes("Upgrade drafts"),
      ),
    "the linked draft",
  )) as HTMLButtonElement
  draft.click()
  expect(opened).toEqual(["draft-1"])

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
  const retry = f.runs(id)[0]!
  await f.engine.tick()
  const due = f.store.get(id)!.next_due_at!
  expect(f.store.claimDue(due)[0]?.state).toBe("skipped")
  await until(() => shown().includes("Skipped"), "the skipped occurrence")
  await click("Stop")
  await until(() => f.store.run(retry.id)?.state === "cancelled", "the stopped run")
  await until(() => shown().includes("Stopped"), "the stopped row")
}, 60_000)

test("an unchanged artifact identity still reports its pending failure after a live row update", async () => {
  const report = container.querySelector(".lz-automata-report")
  const before = materializations
  const priorActions = actions.length
  failAction = "materialize"
  materializeWaiting = false
  holdMaterialize = () => {}
  try {
    await click("Open in")
    await click("Finder")
    await until(() => materializeWaiting, "pending materialize failure")
    expect(materializations).toBe(before + 1)
    // The real stream replaces the owner row, not its identity. Wait for the
    // visible name to prove the notification was consumed before resolving RPC.
    f.repository.atomic((db) =>
      db.query("UPDATE automata SET name='Dependency watch refreshed'").run(),
    )
    await until(() => shown().includes("Dependency watch refreshed"), "live owner row refresh")
    expect(container.querySelector(".lz-automata-report")).toBe(report)
    holdMaterialize!()
    holdMaterialize = undefined
    await until(() => shown().includes("materialize probe"), "same-identity materialize failure")
    expect(actions).toHaveLength(priorActions)
  } finally {
    holdMaterialize?.()
    holdMaterialize = undefined
    failAction = undefined
  }
})

test("artifact action failures are visible and an absent server binding fails closed", async () => {
  try {
    for (const [action, label, message] of [
      ["materialize", "Finder", "materialize probe"],
      ["reveal", "Finder", "The file manager could not reveal the file."],
      ["launch", "Visual Studio Code", "launch probe"],
      ["copy", "Copy path", "copy probe"],
    ] as const) {
      failAction = action
      const before = materializations
      await click("Open in")
      await click(label)
      await until(() => materializations === before + 1, `${action} action materialized`)
      try {
        await until(() => shown().includes(message), `${action} failure`)
      } catch (error) {
        throw new Error(
          `${String(error)}; lastMaterialization=${JSON.stringify(lastMaterialization)}`,
          { cause: error },
        )
      }
    }
    failAction = undefined
    const before = materializations
    view.mounted!.setLocal(undefined)
    await until(() => shown().includes("Artifact connection unavailable."), "absent binding")
    expect(button("Open in")).toBeUndefined()
    expect(button("Download")).toBeUndefined()
    view.mounted!.setLocal(true)
    await until(() => button("Open in"), "restored binding")
    expect(materializations).toBe(before)
  } finally {
    failAction = undefined
    view.mounted!.setLocal(true)
  }
})

test("observed binding roundtrips and disposal still discard pending artifact actions", async () => {
  const priorActions = actions.length
  try {
    for (const retirement of ["binding-roundtrip", "disposal"]) {
      const completed = completedMaterializations
      failAction = retirement === "binding-roundtrip" ? "materialize" : undefined
      materializeWaiting = false
      holdMaterialize = () => {}
      await click("Open in")
      await click("Finder")
      await until(() => materializeWaiting, `${retirement} pending materialization`)
      if (retirement === "binding-roundtrip") {
        view.mounted!.setLocal(false)
        await until(() => shown().includes("Remote artifact"), "binding moved away")
        view.mounted!.setLocal(true)
        await until(() => button("Open in"), "binding returned")
      } else view.mounted!.dispose()
      holdMaterialize!()
      holdMaterialize = undefined
      await until(
        () => completedMaterializations > completed,
        `${retirement} settled materialization`,
      )
      // Flush the action continuation after the RPC's finally, not a timed readiness guess.
      await Promise.resolve()
      expect(actions).toHaveLength(priorActions)
      expect(shown()).not.toContain("materialize probe")
    }
  } finally {
    holdMaterialize?.()
    holdMaterialize = undefined
    failAction = undefined
  }
})

const target = (change: object) => ({
  kind: "task",
  targetID: "task-1",
  taskID: "task-1" as string | null,
  ownerDirectory: "/here",
  ownerSession: "ses_there" as string | null,
  ...change,
})

test("a link of this project opens here; a plan opens on its first task, a draft on the Plan tab", () => {
  const from = { project: "/here" }
  expect(navigate(target({}), from).calls).toEqual([
    ["task", "ses_here", { projectDirectory: "/here", taskID: "task-1" }],
  ])
  expect(
    navigate(target({ kind: "plan", targetID: "plan-1", taskID: "first" }), from).calls,
  ).toEqual([["task", "ses_here", { projectDirectory: "/here", taskID: "first" }]])
  expect(
    navigate(target({ kind: "planning", targetID: "draft-1", taskID: null }), from).calls,
  ).toEqual([["planning", "ses_here", "draft-1"]])
})

test("a link of another repository opens the session that made it there, then its panel", async () => {
  const opened = navigate(target({ ownerDirectory: "/there" }), { project: "/here" })
  expect(opened.calls).toEqual([["tab", "ses_there"]])
  // Listed before the host has read it: the panel waits for its location.
  opened.list({ id: "ses_there", server: { id: "s" } })
  expect(opened.calls).toHaveLength(1)
  opened.list({ id: "ses_there", server: { id: "other" }, location: { directory: "/there" } })
  expect(opened.calls).toHaveLength(1)
  const session = { id: "ses_there", server: { id: "s" }, location: { directory: "/there" } }
  opened.list(session)
  await Bun.sleep(0)
  opened.list({ ...session })
  expect(opened.calls).toEqual([
    ["tab", "ses_there"],
    ["task", "ses_there", { projectDirectory: "/there", taskID: "task-1" }],
  ])
  const left = navigate(target({ ownerDirectory: "/there" }), { project: "/here" })
  left.abort.abort()
  left.list(session)
  expect(left.calls).toEqual([["tab", "ses_there"]])
})

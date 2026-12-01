import { afterAll, beforeAll, expect, test } from "bun:test"
import { Window } from "happy-dom"
import { build } from "vite"
import solid from "vite-plugin-solid"
import { fileURLToPath, pathToFileURL } from "node:url"
import { installRequiredDatabase } from "../../src/storage/installation/required.ts"
import { createStreamsService } from "../../src/streams/rpc.ts"
import { readerPool } from "../../src/streams/pool.ts"
import { firstAttemptID, makeFixture, secondAttemptID, taskID } from "../trajectory/fixture.ts"

const dom = new Window({ url: "https://capacity.localhost" })
const globals = [
  "window",
  "document",
  "Node",
  "Element",
  "HTMLElement",
  "Document",
  "DocumentFragment",
  "Text",
  "Event",
  "MouseEvent",
  "navigator",
] as const
const previous = new Map<string, PropertyDescriptor | undefined>()
let mountCapacity: typeof import("./capacity-entry.tsx").mountCapacity
let mountAgents: typeof import("./agents-entry.tsx").mountAgents
let mountTrajectory: typeof import("./trajectory-entry.ts").mountTrajectory
let mountAttempts: typeof import("./attempts-entry.tsx").mountAttempts
let mountSelectedProject: typeof import("./selected-entry.tsx").mountSelectedProject
let mountProjectPicker: typeof import("./selected-entry.tsx").mountProjectPicker
beforeAll(async () => {
  for (const name of globals) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, { configurable: true, value: dom[name] })
  }
  const outDir = fileURLToPath(
    new URL("../../node_modules/.cache/settings-capacity", import.meta.url),
  )
  await build({
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["browser", "development", "module"] },
    plugins: [solid()],
    build: {
      outDir,
      emptyOutDir: true,
      minify: false,
      lib: {
        entry: fileURLToPath(new URL("./capacity-entry.tsx", import.meta.url)),
        formats: ["es"],
        fileName: "entry",
      },
      rolldownOptions: { output: { codeSplitting: false } },
    },
  })
  mountCapacity = (await import(pathToFileURL(`${outDir}/entry.js`).href)).mountCapacity
  await build({
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["browser", "development", "module"] },
    plugins: [solid()],
    build: {
      outDir,
      emptyOutDir: false,
      minify: false,
      lib: {
        entry: fileURLToPath(new URL("./agents-entry.tsx", import.meta.url)),
        formats: ["es"],
        fileName: "agents",
      },
      rolldownOptions: { output: { codeSplitting: false } },
    },
  })
  mountAgents = (await import(pathToFileURL(`${outDir}/agents.js`).href)).mountAgents
  await build({
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["browser", "development", "module"] },
    plugins: [solid()],
    build: {
      outDir,
      emptyOutDir: false,
      minify: false,
      lib: {
        entry: fileURLToPath(new URL("./trajectory-entry.ts", import.meta.url)),
        formats: ["es"],
        fileName: "trajectory",
      },
      rolldownOptions: { output: { codeSplitting: false } },
    },
  })
  mountTrajectory = (await import(pathToFileURL(`${outDir}/trajectory.js`).href)).mountTrajectory
  await build({
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["browser", "development", "module"] },
    plugins: [solid()],
    build: {
      outDir,
      emptyOutDir: false,
      minify: false,
      lib: {
        entry: fileURLToPath(new URL("./attempts-entry.tsx", import.meta.url)),
        formats: ["es"],
        fileName: "attempts",
      },
      rolldownOptions: { output: { codeSplitting: false } },
    },
  })
  mountAttempts = (await import(pathToFileURL(`${outDir}/attempts.js`).href)).mountAttempts
  await build({
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["browser", "development", "module"] },
    plugins: [solid()],
    build: {
      outDir,
      emptyOutDir: false,
      minify: false,
      lib: {
        entry: fileURLToPath(new URL("./selected-entry.tsx", import.meta.url)),
        formats: ["es"],
        fileName: "selected",
      },
      rolldownOptions: { output: { codeSplitting: false } },
    },
  })
  const selected = await import(pathToFileURL(`${outDir}/selected.js`).href)
  mountSelectedProject = selected.mountSelectedProject
  mountProjectPicker = selected.mountProjectPicker
})

test("agent supplement retains a conflicted draft for retry and clear", async () => {
  const root = dom.document.createElement("main")
  dom.document.body.append(root)
  const ui = mountAgents(root as never)
  await tick()
  expect(root.textContent).toContain("packaged")
  expect(root.textContent).toContain("Registry, no file")
  const input = root.querySelector<HTMLTextAreaElement>('[aria-label="Project supplement"]')!
  expect(input.value).toBe("saved")
  input.value = "draft"
  input.dispatchEvent(new dom.Event("input", { bubbles: true }))
  ui.conflict()
  const click = (text: string) =>
    [...root.querySelectorAll("button")].find((button) => button.textContent === text)!.click()
  click("Save")
  await tick()
  expect(root.textContent).toContain("Conflict")
  expect(input.value).toBe("draft")
  expect(ui.writes[0]).toMatchObject({
    key: "p",
    agentID: "custom",
    expectedRevision: 1,
    instructions: "draft",
  })
  click("Save")
  await tick()
  expect(ui.writes[1]).toMatchObject({ expectedRevision: 2, instructions: "draft" })
  click("Clear")
  await tick()
  expect(ui.writes[2]).toMatchObject({ expectedRevision: 3, instructions: null })
  ui.dispose()
})

test("a whitespace-only save displays the authoritative cleared supplement", async () => {
  const root = dom.document.createElement("main")
  dom.document.body.append(root)
  const ui = mountAgents(root as never, { normalizeClear: true })
  try {
    await tick()
    expect(root.textContent).toContain("Project: PRJ")
    const input = root.querySelector<HTMLTextAreaElement>('[aria-label="Project supplement"]')!
    input.value = " \n "
    input.dispatchEvent(new dom.Event("input", { bubbles: true }))
    ;[...root.querySelectorAll("button")].find((button) => button.textContent === "Save")!.click()
    await tick()
    expect(input.value).toBe("")
  } finally {
    ui.dispose()
    root.remove()
  }
})

test("agent reopen refreshes clean content but retains an unsaved draft", async () => {
  const root = dom.document.createElement("main")
  dom.document.body.append(root)
  const ui = mountAgents(root as never)
  await tick()
  ui.external("external")
  ui.reopen()
  await tick()
  let input = root.querySelector<HTMLTextAreaElement>('[aria-label="Project supplement"]')!
  expect(input.value).toBe("external")
  input.value = "local draft"
  input.dispatchEvent(new dom.Event("input", { bubbles: true }))
  ui.external("newer remote")
  ui.reopen()
  await tick()
  input = root.querySelector<HTMLTextAreaElement>('[aria-label="Project supplement"]')!
  expect(input.value).toBe("local draft")
  ui.dispose()
})

test("agent drafts stay with their server and canonical project", async () => {
  const root = dom.document.createElement("main")
  dom.document.body.append(root)
  const ui = mountAgents(root as never)
  await tick()
  let input = root.querySelector<HTMLTextAreaElement>('[aria-label="Project supplement"]')!
  input.value = "first project"
  input.dispatchEvent(new dom.Event("input", { bubbles: true }))
  ui.switchProject(true)
  await tick()
  input = root.querySelector<HTMLTextAreaElement>('[aria-label="Project supplement"]')!
  expect(input.value).toBe("other")
  expect(root.textContent).toContain("OTHER")
  ui.switchProject(false)
  await tick()
  input = root.querySelector<HTMLTextAreaElement>('[aria-label="Project supplement"]')!
  expect(input.value).toBe("first project")
  ui.dispose()
})

test("late agent reads do not replace the selected project's view", async () => {
  const root = dom.document.createElement("main")
  dom.document.body.append(root)
  const ui = mountAgents(root as never, { deferRead: true })
  await tick()
  ui.switchProject(true)
  await tick()
  expect(root.querySelector<HTMLTextAreaElement>('[aria-label="Project supplement"]')?.value).toBe(
    "other",
  )
  ui.finishRead()
  await tick()
  expect(root.querySelector<HTMLTextAreaElement>('[aria-label="Project supplement"]')?.value).toBe(
    "other",
  )
  ui.dispose()
})

test("agent save preserves text entered while its write is pending", async () => {
  const root = dom.document.createElement("main")
  dom.document.body.append(root)
  const ui = mountAgents(root as never, { deferWrite: true })
  await tick()
  const input = root.querySelector<HTMLTextAreaElement>('[aria-label="Project supplement"]')!
  input.value = "sent"
  input.dispatchEvent(new dom.Event("input", { bubbles: true }))
  const save = [...root.querySelectorAll("button")].find((button) => button.textContent === "Save")!
  save.click()
  input.value = "newer"
  input.dispatchEvent(new dom.Event("input", { bubbles: true }))
  save.click()
  expect(ui.writes).toHaveLength(1)
  ui.finishWrite()
  await tick()
  expect(input.value).toBe("newer")
  ui.dispose()
})

test("an agent conflict remains visible after hiding and reopening Settings", async () => {
  const root = dom.document.createElement("main")
  dom.document.body.append(root)
  const ui = mountAgents(root as never, { deferWrite: true })
  await tick()
  let input = root.querySelector<HTMLTextAreaElement>('[aria-label="Project supplement"]')!
  input.value = "sent"
  input.dispatchEvent(new dom.Event("input", { bubbles: true }))
  ;[...root.querySelectorAll("button")].find((button) => button.textContent === "Save")!.click()
  ui.reopen()
  await tick()
  expect(root.textContent).toContain("Saving agent supplement")
  input = root.querySelector<HTMLTextAreaElement>('[aria-label="Project supplement"]')!
  input.value = "newer local text"
  input.dispatchEvent(new dom.Event("input", { bubbles: true }))
  ui.conflict()
  ui.finishWrite()
  await tick()
  expect(root.textContent).toContain("Conflict")
  expect(input.value).toBe("newer local text")
  ui.dispose()
})

test("trajectory target selects only an actual attempt belonging to its task", async () => {
  const found = mountTrajectory("real-attempt")
  await tick()
  expect(found.model.data().selection).toEqual({ kind: "attempt", id: "real-attempt" })
  found.dispose()
  const missing = mountTrajectory("missing-attempt")
  await tick()
  expect(missing.model.data().selection).toBeNull()
  expect(missing.model.data().error).toContain("Attempt missing-attempt is unavailable")
  missing.dispose()
  const foreign = mountTrajectory("real-attempt", "another-project")
  await tick()
  expect(foreign.model.data().selection).toBeNull()
  expect(foreign.model.data().error).toContain("unavailable in this project or scope")
  foreign.dispose()
})

test("the installed registry's agent row opens the exact older attempt in Trajectory", async () => {
  const { repository, directory, close } = makeFixture()
  installRequiredDatabase(repository, {
    projectDirectory: directory,
    projectID: "project",
    options: {},
  })
  const pool = readerPool(repository.path, { workers: 1 })
  const service = createStreamsService({
    pool,
    changed: () => {},
    context: {
      projectID: "project",
      projectDirectory: directory,
      projectIds: () => ["project"],
      read: (run) => repository.read(run),
      assertRead: async () => {},
      assertAction: async () => {},
    },
  })
  const root = dom.document.createElement("main")
  dom.document.body.append(root)
  try {
    repository.atomic((db) =>
      db
        .query(
          "UPDATE runner_attempts SET policy=json_set(policy,'$.agent','custom') WHERE task_id=?",
        )
        .run(taskID),
    )
    const rpc = {
      ...service,
      open: (input: Parameters<typeof service.open>[0], options?: { signal?: AbortSignal }) =>
        service.open(input, options?.signal),
      read: async (input: Parameters<typeof service.read>[0]) => service.read(input),
      close: async (input: Parameters<typeof service.close>[0]) => service.close(input),
      touch: async (input: Parameters<typeof service.touch>[0]) => service.touch(input),
    }
    const ui = mountAttempts(root as never, [], "ready", { rpc, projectDirectory: directory })
    try {
      const button = (attemptID: string) =>
        [...root.querySelectorAll("button")].find(
          (item) =>
            item.textContent === "Open attempt trajectory" &&
            item.parentElement?.textContent?.includes(attemptID),
        )
      const deadline = Date.now() + 5_000
      while (!button(firstAttemptID) && Date.now() < deadline) await Bun.sleep(10)
      expect(button(firstAttemptID), root.textContent ?? "").toBeDefined()
      button(firstAttemptID)!.click()
      const selectionDeadline = Date.now() + 5_000
      while (!ui.model.data().selection && Date.now() < selectionDeadline) await Bun.sleep(10)
      expect(ui.model.data().taskID).toBe(taskID)
      expect(ui.model.data().selection).toEqual({ kind: "attempt", id: firstAttemptID })
      button(secondAttemptID)!.click()
      expect(ui.model.data().selection).toEqual({ kind: "attempt", id: secondAttemptID })
    } finally {
      ui.dispose()
    }
  } finally {
    root.remove()
    service.dispose()
    await pool.close()
    close()
  }
})

test("agent attempts show an honest empty state", async () => {
  const root = dom.document.createElement("main")
  dom.document.body.append(root)
  const ui = mountAttempts(root as never, [])
  await tick()
  expect(root.textContent).toContain("No recorded attempts for this agent")
  expect(root.querySelector("button")).toBeNull()
  ui.dispose()
})

test("an unfinished attempt index does not claim that no history exists", async () => {
  const root = dom.document.createElement("main")
  dom.document.body.append(root)
  const ui = mountAttempts(root as never, [], "backfilling")
  await tick()
  expect(root.textContent).toContain("Indexing earlier attempts")
  expect(root.textContent).not.toContain("No recorded attempts")
  ui.dispose()
})

test("project picker exposes CSS-safe values and preserves the exact server and session key", () => {
  const root = dom.document.createElement("main")
  dom.document.body.append(root)
  const ui = mountProjectPicker(root as never)
  try {
    const picker = root.querySelector("select")!
    const values = [...picker.options].map((option) => option.value)
    expect(values).toEqual(["local%0Ases_shared", "remote%22server%0Ases_shared"])
    picker.value = values[1]!
    picker.dispatchEvent(new dom.Event("change", { bubbles: true }))
    expect(ui.selected()).toBe('remote"server\nses_shared')
  } finally {
    ui.dispose()
    root.remove()
  }
})

test("selected setup summary uses canonical project and dated historical proof", async () => {
  const root = dom.document.createElement("main")
  dom.document.body.append(root)
  const dispose = mountSelectedProject(root as never, {
    key: "project-key",
    code: "PRJ",
    name: "Project",
    checkouts: ["/canonical"],
    state: "active",
    revision: 4,
    proofDate: 1700000000000,
    proofCounts: { total: 1, proven: 0, failed: 1, notRun: 0 },
  })
  await tick()
  expect(root.textContent).toContain("PRJ · /canonical · server")
  expect(root.textContent).toContain("Active profile · revision 4")
  expect(root.textContent).toContain("historical evidence, not current health")
  expect(root.textContent).not.toContain("worker")
  dispose()
})

test("selected setup distinguishes optional absence from unreadable active profile", async () => {
  for (const [state, revision, expected] of [
    ["no-profile", null, "No profile · setup is optional"],
    ["invalid-unreadable", 9, "Profile unreadable · revision 9"],
  ] as const) {
    const root = dom.document.createElement("main")
    dom.document.body.append(root)
    const dispose = mountSelectedProject(root as never, {
      key: "project-key",
      code: "PRJ",
      name: "Project",
      checkouts: ["/canonical"],
      state,
      revision,
      proofDate: null,
      proofCounts: { total: 0, proven: 0, failed: 0, notRun: 0 },
    })
    await tick()
    expect(root.textContent).toContain(expected)
    dispose()
  }
})
afterAll(() => {
  for (const [name, descriptor] of previous)
    descriptor
      ? Object.defineProperty(globalThis, name, descriptor)
      : delete (globalThis as Record<string, unknown>)[name]
})
const tick = async () => {
  await Bun.sleep(0)
  await Bun.sleep(0)
}
test("untouched saves preserve ceilings and inherited roots", async () => {
  const root = dom.document.createElement("main")
  dom.document.body.append(root)
  const ui = mountCapacity(root as never)
  await tick()
  for (const title of [
    "Global total",
    "Project total",
    "Branch root: /repo",
    "Branch root: /other",
    "Default branch-root limit",
  ]) {
    const row = [...root.querySelectorAll("[data-row]")].find(
      (item) => item.querySelector("h3")?.textContent === title,
    )
    expect(row).toBeDefined()
    ;[...row!.querySelectorAll("button")].find((button) => button.textContent === "Save")!.click()
  }
  await tick()
  expect(ui.writes).toEqual([])
  const input = root.querySelector<HTMLInputElement>('[aria-label="Limit project"]')!
  input.value = "4"
  input.dispatchEvent(new dom.Event("input", { bubbles: true }))
  const row = [...root.querySelectorAll("[data-row]")].find(
    (item) => item.querySelector("h3")?.textContent === "Project total",
  )!
  row.querySelector("button")!.click()
  await tick()
  expect(ui.writes).toEqual([
    {
      method: "setCapacitySetting",
      input: { sessionID: "s", scope: { kind: "project", key: "p" }, name: "limit", value: 4 },
    },
  ])
  const rootRow = [...root.querySelectorAll("[data-row]")].find(
    (item) => item.querySelector("h3")?.textContent === "Branch root: /other",
  )!
  const rootInput = rootRow.querySelector("input")!
  rootInput.value = ""
  rootInput.dispatchEvent(new dom.Event("input", { bubbles: true }))
  ;[...rootRow.querySelectorAll("button")].find((button) => button.textContent === "Save")!.click()
  await tick()
  expect(ui.writes.at(-1)).toEqual({
    method: "setRootCapacity",
    input: { sessionID: "s", projectKey: "p", rootKey: "/other", limit: null },
  })
  ;[...rootRow.querySelectorAll("button")]
    .find((button) => button.textContent === "Inherit")!
    .click()
  await tick()
  expect(ui.writes.at(-1)).toEqual({
    method: "clearRootCapacity",
    input: { sessionID: "s", projectKey: "p", rootKey: "/other" },
  })
  ui.dispose()
})

test("a pending capacity write cannot erase a newer draft or be submitted twice", async () => {
  const root = dom.document.createElement("main")
  dom.document.body.append(root)
  const ui = mountCapacity(root as never, { deferred: true })
  await tick()
  const input = root.querySelector<HTMLInputElement>('[aria-label="Limit project"]')!
  const row = [...root.querySelectorAll("[data-row]")].find(
    (item) => item.querySelector("h3")?.textContent === "Project total",
  )!
  const type = (value: string) => {
    input.value = value
    input.dispatchEvent(new dom.Event("input", { bubbles: true }))
  }
  type("4")
  row.querySelector("button")!.click()
  type("6")
  row.querySelector("button")!.click()
  expect(ui.writes).toHaveLength(1)
  ui.finish(true)
  await tick()
  expect(input.value).toBe("6")
  row.querySelector("button")!.click()
  expect(ui.writes).toHaveLength(2)
  expect(ui.writes[1]?.input).toMatchObject({ value: 6 })
  ui.finish(true)
  await tick()
  ui.dispose()
})

test("capacity drafts follow the canonical project across its worktrees", async () => {
  const root = dom.document.createElement("main")
  dom.document.body.append(root)
  const ui = mountCapacity(root as never)
  await tick()
  let input = root.querySelector<HTMLInputElement>('[aria-label="Limit project"]')!
  input.value = "7"
  input.dispatchEvent(new dom.Event("input", { bubbles: true }))
  ui.switchCheckout(true)
  await tick()
  input = root.querySelector<HTMLInputElement>('[aria-label="Limit project"]')!
  expect(input.value).toBe("7")
  ui.dispose()
})

test("a refused capacity write remains visible after switching worktrees", async () => {
  const root = dom.document.createElement("main")
  dom.document.body.append(root)
  const ui = mountCapacity(root as never, { deferred: true })
  await tick()
  const input = root.querySelector<HTMLInputElement>('[aria-label="Limit project"]')!
  input.value = "9"
  input.dispatchEvent(new dom.Event("input", { bubbles: true }))
  const projectRow = () =>
    [...root.querySelectorAll("[data-row]")].find(
      (row) => row.querySelector("h3")?.textContent === "Project total",
    )!
  projectRow().querySelector("button")!.click()
  ui.switchCheckout(true)
  await tick()
  expect(root.textContent).toContain("Saving capacity")
  projectRow().querySelector("button")!.click()
  expect(ui.writes).toHaveLength(1)
  ui.finish(false)
  await tick()
  expect(root.textContent).toContain("Could not save capacity")
  expect(root.querySelector<HTMLInputElement>('[aria-label="Limit project"]')?.value).toBe("9")
  ui.dispose()
})

test("capacity shows parent bounds and refuses invalid limits without writing", async () => {
  const root = dom.document.createElement("main")
  dom.document.body.append(root)
  const ui = mountCapacity(root as never)
  await tick()
  const inherited = [...root.querySelectorAll("[data-row]")].find(
    (row) => row.querySelector("h3")?.textContent === "Branch root: /other",
  )!
  expect(inherited.textContent).toContain("Configured: 5")
  expect(inherited.textContent).toContain("Effective: 3")
  expect(root.textContent).toContain("Over limit: admitted work is finishing.")
  const input = root.querySelector<HTMLInputElement>('[aria-label="Limit project"]')!
  input.value = "0"
  input.dispatchEvent(new dom.Event("input", { bubbles: true }))
  const project = [...root.querySelectorAll("[data-row]")].find(
    (row) => row.querySelector("h3")?.textContent === "Project total",
  )!
  project.querySelector("button")!.click()
  expect(root.textContent).toContain("Enter a positive whole number.")
  expect(ui.writes).toEqual([])
  ui.dispose()
})

import { afterAll, beforeAll, expect, test } from "bun:test"
import { Window } from "happy-dom"
import { build } from "vite"
import solid from "vite-plugin-solid"
import { fileURLToPath, pathToFileURL } from "node:url"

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

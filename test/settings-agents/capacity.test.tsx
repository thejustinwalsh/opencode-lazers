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
let mount: typeof import("./capacity-entry.tsx").mount
let mountAgents: typeof import("./agents-entry.tsx").mount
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
  mount = (await import(pathToFileURL(`${outDir}/entry.js`).href)).mount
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
  mountAgents = (await import(pathToFileURL(`${outDir}/agents.js`).href)).mount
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
  const ui = mount(root as never)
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

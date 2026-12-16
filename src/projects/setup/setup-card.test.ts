import { expect, test } from "bun:test"
import {
  Window,
  type HTMLButtonElement,
  type HTMLInputElement,
  type HTMLTextAreaElement,
} from "happy-dom"
import { version as packageVersion } from "../../../package.json"
import { setupCardHTML } from "./setup-card.ts"

test("the setup card keeps each decision distinct and advances the visible proof to the saved revision", async () => {
  const window = new Window()
  const { document } = window
  const script = setupCardHTML.split("<script>")[1]!.split("</script>")[0]!
  document.write(setupCardHTML.split("<script>")[0]!)
  const parent = {
    postMessage: (_message: { id?: string; method?: string; params?: { height?: number } }) => {},
  }
  const heights: number[] = []
  let cardHeight = 212.4
  Object.defineProperty(document.querySelector("main"), "getBoundingClientRect", {
    value: () => ({ height: cardHeight }),
  })
  let notifyResize = () => {}
  let frame: (() => void) | undefined
  const flushResize = () => {
    const callback = frame
    frame = undefined
    callback?.()
  }
  let lastRequest = ""
  let initialize: unknown
  parent.postMessage = (message) => {
    if (message.method === "ui/initialize") initialize = message.params
    if (message.method === "tools/call") lastRequest = message.id!
    if (message.method === "ui/notifications/size-changed") heights.push(message.params!.height!)
  }
  const timer = new Map<number, () => void>()
  let timerID = 0
  new Function(
    "parent",
    "document",
    "addEventListener",
    "setTimeout",
    "clearTimeout",
    "ResizeObserver",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    script,
  )(
    parent,
    document,
    window.addEventListener.bind(window),
    (callback: () => void) => {
      timer.set(++timerID, callback)
      return timerID
    },
    (id: number) => timer.delete(id),
    class {
      constructor(callback: () => void) {
        notifyResize = callback
      }
      observe() {
        notifyResize()
      }
      disconnect() {}
    },
    (callback: () => void) => {
      frame = callback
      return 1
    },
    () => {
      frame = undefined
    },
  )
  expect(initialize).toEqual({
    appInfo: { name: "LAZERS project verification", version: packageVersion },
    appCapabilities: {},
    protocolVersion: "2026-01-26",
  })
  const incoming = (message: object) => {
    const event = new window.Event("message")
    Object.assign(event, { source: parent, data: { jsonrpc: "2.0", ...message } })
    window.dispatchEvent(event)
  }
  const result = (structuredContent: object) =>
    incoming({
      method: "ui/notifications/tool-result",
      params: { structuredContent },
    })
  const text = (id: string) => document.getElementById(id)?.textContent
  const fresh = { name: "Field Guide", state: "no-profile", revision: null }
  const choices = [{ label: "Check presence" }, { label: "Check contents" }]
  expect(frame).toBeUndefined()
  const firstQuestion = { ...fresh, question: { prompt: "What should pass?", options: choices } }
  result(firstQuestion)
  notifyResize()
  flushResize()
  expect(heights).toEqual([213])
  const firstOption = document.querySelector("#options li")
  result(structuredClone(firstQuestion))
  notifyResize()
  flushResize()
  expect(document.querySelector("#options li")).toBe(firstOption)
  expect(heights).toEqual([213])
  cardHeight = 177
  notifyResize()
  flushResize()
  expect(heights).toEqual([213, 177])
  expect(text("question-title")).toBe("What should pass?")
  expect(text("next")).toContain("Answer in the OpenCode question")
  expect(document.querySelectorAll("input")).toHaveLength(0)
  result({ ...fresh, question: { prompt: "Which format?", options: choices } })
  expect(text("question-title")).toBe("Which format?")
  expect(document.querySelectorAll("#options li")).toHaveLength(2)

  incoming({ id: "setup-card-init", result: { hostCapabilities: { serverTools: true } } })
  const saved = {
    ...fresh,
    state: "active",
    revision: 1,
    active: { toolchains: [], verify: ["readme"], audit: "off" },
  }
  result({ ...saved, proposal: { toolchains: [], checks: ["docs"], audit: "off" } })
  expect(text("status")).toBe("Proposed settings")
  document.querySelector<HTMLButtonElement>("button#refresh")!.click()
  incoming({ id: lastRequest, result: { structuredContent: saved } })
  expect(text("status")).toBe("Proposed settings")
  expect(text("check-names")).toBe("Checks: docs")
  document.querySelector<HTMLButtonElement>("button#refresh")!.click()
  incoming({
    id: lastRequest,
    result: {
      structuredContent: {
        ...saved,
        revision: 2,
        proofCounts: { total: 1, proven: 1, failed: 0, notRun: 0 },
      },
    },
  })
  expect(text("status")).toBe("Checks proven")

  const proofPreview = {
    ...fresh,
    followProof: true,
    proposal: { toolchains: [], checks: ["readme"], audit: "off" },
  }
  result(proofPreview)
  expect(document.getElementById("question")?.hasAttribute("hidden")).toBe(true)
  expect(text("status")).toBe("Preparing checks")
  timer.values().next().value!()
  expect(lastRequest).toStartWith("setup-refresh-")
  incoming({
    id: lastRequest,
    result: { structuredContent: { ...fresh, running: { phase: "verify:readme", fresh: true } } },
  })
  expect(text("status")).toBe("Proving setup")

  timer.values().next().value!()
  incoming({
    id: lastRequest,
    result: {
      structuredContent: {
        ...fresh,
        state: "active",
        revision: 1,
        active: { toolchains: [], verify: ["readme"] },
        savedChecks: [
          { id: "readme", command: "test -s README.md", outcome: "proven", durationMs: 15020 },
          { id: "examples", command: "test -d examples", outcome: "failed", durationMs: 1230 },
          { id: "license", command: "test -f LICENSE", outcome: "not-run", durationMs: null },
        ],
        proofCounts: { total: 3, proven: 1, failed: 1, notRun: 1 },
      },
    },
  })
  result(structuredClone(proofPreview))
  expect(text("status")).toBe("Check failed")
  expect(text("saved-results-title")).toBe("Saved verification checks")
  expect([...document.querySelectorAll(".check-result")].map((item) => item.textContent)).toEqual([
    "Passed · 15.02 s",
    "Failed · 1.23 s",
    "Not run",
  ])
  expect([...document.querySelectorAll(".check-command")].map((item) => item.textContent)).toEqual([
    "test -s README.md",
    "test -d examples",
    "test -f LICENSE",
  ])
  document.querySelector<HTMLButtonElement>("button#edit-checks")!.click()
  const command = document.querySelector<HTMLInputElement>('input[name="command"]')!
  command.value = "test -f README.md"
  document
    .querySelector("form#edit-form")!
    .dispatchEvent(new window.Event("submit", { cancelable: true }))
  const draft = document.querySelector<HTMLTextAreaElement>("textarea#request-text")!
  expect(draft.value).toContain("revision 1")
  expect(draft.value).toContain('"command": "test -f README.md"')
  expect(text("saved-checks")).toContain("test -s README.md")
  expect(timer.size).toBe(0)
  result({
    ...fresh,
    state: "active",
    revision: 2,
    proofCounts: { total: 1, proven: 1, failed: 0, notRun: 0 },
    savedChecks: [{ id: "readme", command: "test -s README.md", outcome: "not-run" }],
  })
  expect(text("status")).toBe("Proof incomplete")
  expect(document.querySelector("form#edit-form")?.hasAttribute("hidden")).toBe(true)
  await window.close()
})

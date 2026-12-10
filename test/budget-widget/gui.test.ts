import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import type { HTMLButtonElement, HTMLInputElement } from "happy-dom"
import solid from "vite-plugin-solid"
import { build } from "vite"
import { fileURLToPath, pathToFileURL } from "node:url"
import { unavailable } from "../../src/budget/contract.ts"

const DOM_NAMES = [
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
  "KeyboardEvent",
  "navigator",
] as const

function installDom(dom: Window) {
  const previous = new Map<string, PropertyDescriptor | undefined>()
  for (const name of DOM_NAMES) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, { configurable: true, value: dom[name] })
  }
  return previous
}

function restoreDom(previous: Map<string, PropertyDescriptor | undefined>) {
  for (const name of DOM_NAMES) {
    const value = previous.get(name)
    if (value) Object.defineProperty(globalThis, name, value)
    else Reflect.deleteProperty(globalThis, name)
  }
}

let harnessModule: typeof import("./dom-entry.tsx") | undefined

async function loadHarness() {
  if (harnessModule) return harnessModule
  const outDir = fileURLToPath(new URL("../../node_modules/.cache/budget-dom", import.meta.url))
  await build({
    configFile: false,
    resolve: { conditions: ["browser", "development", "module"] },
    plugins: [solid()],
    build: {
      outDir,
      emptyOutDir: true,
      minify: false,
      lib: {
        entry: fileURLToPath(new URL("./dom-entry.tsx", import.meta.url)),
        formats: ["es"],
        fileName: "budget-dom",
      },
      rolldownOptions: { output: { codeSplitting: false } },
    },
  })
  harnessModule = (await import(
    pathToFileURL(`${outDir}/budget-dom.js`).href
  )) as typeof import("./dom-entry.tsx")
  return harnessModule
}

test("native header/settings remain reactive, compact, shared and opt-in across reopen", async () => {
  const dom = new Window({ url: "https://budget-widget.localhost" })
  const previous = installDom(dom)
  let dispose: (() => void) | undefined
  try {
    const { harness } = await loadHarness()
    const root = dom.document.createElement("main")
    dom.document.body.append(root)
    const api = harness(root as unknown as HTMLElement)
    dispose = api.dispose
    const tick = () => Bun.sleep(0)
    expect(root.querySelectorAll(".lazers-budget").length).toBe(0)
    expect(api.requests).toBe(0)
    const enable = root.querySelector<HTMLInputElement>('[role="switch"]')!
    enable.checked = true
    enable.dispatchEvent(new dom.Event("change", { bubbles: true }))
    await tick()
    expect(api.requests).toBe(1)
    expect(root.querySelectorAll(".lazers-budget").length).toBe(2)
    expect(root.querySelector(".lazers-budget")?.textContent).toBe("60%")
    expect(root.querySelector(".lazers-budget")?.getAttribute("data-tone")).toBe("normal")
    const tooltipLines = () => [...root.querySelectorAll(".lazers-budget-tooltip")][0]!.children
    expect([...tooltipLines()].map((line) => line.textContent)).toEqual([
      "OpenCode Go · 60% of the monthly allowance",
      expect.stringContaining("Monthly 60% · resets"),
      expect.stringContaining("5-hour 112.3% · resets"),
    ])
    expect(root.querySelector(".lazers-budget")?.getAttribute("aria-label")).toBe(
      "OpenCode Go · 60% of the monthly allowance. Open LAZERS settings.",
    )
    api.setSettings({ mode: "rolling" })
    await tick()
    expect(root.querySelector(".lazers-budget")?.textContent).toBe("112%")
    expect(root.querySelector(".budget-value")?.getAttribute("stroke-dasharray")).toBe("100 100")
    api.setCompact(true)
    await tick()
    expect(root.querySelector(".lazers-budget span")).toBeNull()
    const button = root.querySelector<HTMLButtonElement>(".lazers-budget")!
    button.focus()
    expect(dom.document.activeElement).toBe(button)
    button.click()
    // The budget has no page of its own: the ring opens the one LAZERS page.
    expect(api.openedPage).toBe("lazers")
    // Only the chosen provider's fields render.
    expect(root.querySelector('[aria-label="Allowance"]')).not.toBeNull()
    expect(root.querySelector('[aria-label="Weekly budget in US dollars"]')).toBeNull()
    api.setCompact(false)
    api.setUsage({
      ...unavailable(),
      status: "available",
      creditUSD: 120.4,
      byokUSD: 60.2,
      coverageStart: Date.now() - 3600000,
      observedAt: Date.now(),
      reason: "Configured key only; spend before tracking started is not counted.",
    })
    api.setSettings({ provider: "openrouter" })
    await tick()
    expect(root.querySelector(".lazers-budget")?.textContent).toBe("$181")
    expect(root.querySelector(".lazers-budget")?.textContent).not.toContain("*")
    expect([...tooltipLines()].map((line) => line.textContent)).toEqual([
      "OpenRouter · $181 of $300 this week",
      "Credits $120 · BYOK $60",
      expect.stringContaining("Configured key · since"),
      expect.stringContaining("Resets"),
    ])
    expect(root.querySelector(".lazers-budget")?.getAttribute("aria-label")).toBe(
      "OpenRouter · $181 of $300 this week. Open LAZERS settings.",
    )
    expect(root.querySelector('[aria-label="Allowance"]')).toBeNull()
    expect(root.querySelector(".lazers-budget")?.getAttribute("data-tone")).toBe("normal")
    api.setSettings({ weeklyUSD: 200 })
    await tick()
    expect(root.querySelector(".lazers-budget")?.getAttribute("data-tone")).toBe("warning")
    api.setSettings({ weeklyUSD: 180 })
    await tick()
    expect(root.querySelector(".lazers-budget")?.getAttribute("data-tone")).toBe("critical")
    api.setSettings({ weeklyUSD: 200 })
    await tick()
    const budget = root.querySelector<HTMLInputElement>(
      '[aria-label="Weekly budget in US dollars"]',
    )!
    budget.value = "0"
    budget.dispatchEvent(new dom.Event("input", { bubbles: true }))
    await tick()
    expect(api.settings().weeklyUSD).toBe(200)
    expect(root.querySelector('[role="alert"]')?.textContent).toContain("greater than zero")
    api.setConnected(false)
    await tick()
    // No reading: a dashed ring and no text. Never a dash or "unknown".
    expect(root.querySelector(".lazers-budget")?.textContent).toBe("")
    api.setUsage({
      ...unavailable("Tracking started this week; earlier spend is not counted."),
      coverageStart: Date.now(),
    })
    api.setConnected(true)
    api.replaceClient()
    await tick()
    expect(root.querySelector(".lazers-budget")?.textContent).toBe("")
    expect(root.querySelector(".lazers-budget")?.getAttribute("data-tone")).toBe("none")
    expect(root.querySelector(".lazers-budget .budget-value")).toBeNull()
    expect([...tooltipLines()].map((line) => line.textContent)).toEqual([
      "OpenRouter",
      "Tracking started this week; earlier spend is not counted.",
      expect.stringContaining("Configured key · since"),
    ])
    expect(root.querySelector(".lazers-budget")?.getAttribute("aria-label")).toBe(
      "OpenRouter usage, no reading yet. Open LAZERS settings.",
    )
    api.setSettings({ enabled: false })
    await tick()
    const calls = api.requests
    api.setActive(false)
    api.setActive(true)
    await tick()
    expect(api.requests).toBe(calls)
    expect(root.querySelector(".lazers-budget")).toBeNull()
    api.reopen()
    await tick()
    expect(api.settings()).toMatchObject({ enabled: false, provider: "openrouter", weeklyUSD: 200 })
    const savedSettings = JSON.parse(JSON.stringify(api.settings()))
    api.dispose()
    const reopened = harness(root as unknown as HTMLElement, savedSettings)
    dispose = reopened.dispose
    await tick()
    expect(reopened.settings()).toMatchObject({
      enabled: false,
      provider: "openrouter",
      weeklyUSD: 200,
    })
    expect(reopened.requests).toBe(0)
  } finally {
    dispose?.()
    restoreDom(previous)
    await dom.happyDOM.close()
  }
})

test("header churn and silent client replacement never restart the polling lease", async () => {
  const dom = new Window({ url: "https://budget-widget.localhost" })
  const previous = installDom(dom)
  let dispose: (() => void) | undefined
  try {
    const { harness } = await loadHarness()
    const root = dom.document.createElement("main")
    dom.document.body.append(root)
    const api = harness(
      root as unknown as HTMLElement,
      { enabled: true, provider: "go", mode: "monthly", weeklyUSD: 300 },
      // One visible header: the real desktop shape where the lease has a
      // single listener, so every teardown aborts the in-flight read.
      1,
    )
    dispose = api.dispose
    const tick = () => Bun.sleep(0)
    await tick()
    // Both headers share one window lease: the initial load runs exactly once.
    expect(api.requests).toBe(1)
    // Host churn: an equal settings object re-emitted and header re-renders
    // re-run the reactive effect. Every churn cycle used to abort the in-flight
    // read (a 499 in the server log) and restart it, turning render churn at
    // rate R into R provider requests per second. None may reach the network.
    for (let i = 0; i < 5; i++) {
      api.setSettings({ ...api.settings() })
      api.setCompact(i % 2 === 0)
      await tick()
    }
    expect(api.requests).toBe(1)
    // A replaced API client under the same server ref is read fresh on the next
    // use; the lease itself must not be rebuilt for it.
    api.replaceClient()
    await tick()
    expect(api.requests).toBe(1)
    expect(api.getRequestCounts()).toEqual([1, 0])
    // A real reconnect flips the connected gate: the lease is rebuilt, and the
    // rebuild reads through the replacement client.
    api.setConnected(false)
    await tick()
    api.setConnected(true)
    await tick()
    expect(api.requests).toBe(2)
    expect(api.getRequestCounts()).toEqual([1, 1])
  } finally {
    dispose?.()
    restoreDom(previous)
    await dom.happyDOM.close()
  }
})

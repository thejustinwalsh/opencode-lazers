import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import { build } from "vite"
import solid from "vite-plugin-solid"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type * as InventoryEntry from "./inventory-entry.tsx"
import { operatorRadar } from "./operator-fixture.ts"

async function until(label: string, condition: () => boolean, evidence?: () => unknown) {
  for (let i = 0; i < 1000; i++) {
    if (condition()) return
    await Bun.sleep(10)
  }
  throw new Error(`Timed out: ${label}${evidence ? `: ${JSON.stringify(evidence())}` : ""}`)
}

test("sessionless Radar mounts all views and pages real operator inventory within fixed leases", async () => {
  const dom = new Window({ url: "http://localhost" })
  const names = [
    "window",
    "document",
    "Node",
    "Element",
    "HTMLElement",
    "SVGElement",
    "Document",
    "DocumentFragment",
    "Text",
    "Event",
    "MouseEvent",
    "MutationObserver",
    "customElements",
    "navigator",
    "location",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
  ]
  const previous = new Map(
    names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  )
  for (const name of names) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: (dom as unknown as Record<string, unknown>)[name],
    })
  }
  const directory = await mkdtemp(join(tmpdir(), "radar-inventory-"))
  const radar = await operatorRadar()
  let mounted: ReturnType<typeof InventoryEntry.mount> | undefined
  try {
    await build({
      configFile: false,
      resolve: { conditions: ["browser", "development", "module"] },
      define: { __LAZERS_RADAR_WORKER_SOURCE__: JSON.stringify("") },
      plugins: [solid()],
      build: {
        outDir: directory,
        minify: false,
        lib: {
          entry: fileURLToPath(new URL("./inventory-entry.tsx", import.meta.url)),
          formats: ["es"],
          fileName: "entry",
        },
        rolldownOptions: { output: { codeSplitting: false } },
      },
    })
    const entry = (await import(
      pathToFileURL(join(directory, "entry.js")).href
    )) as typeof InventoryEntry
    const container = dom.document.createElement("div") as unknown as HTMLElement
    container.style.cssText = "width: 960px; height: 640px"
    dom.document.body.append(container as never)
    const pages = () =>
      container.querySelector('[aria-label="Radar inventory pages"]')?.textContent ?? ""
    const button = (label: string) =>
      container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)
    const rows = () =>
      [...container.querySelectorAll("[data-session-id]")].map((row) =>
        row.getAttribute("data-session-id"),
      )
    const workerOpens: [string, string | undefined][] = []
    const leases = (source: string) =>
      [...radar.opened.values()].filter((open) => open.source === source)
    const detailBudget = () => [
      leases("radar.nativeCalls").length,
      leases("radar.steps").length,
      leases("radar.history").length,
      ...leases("radar.transcripts").map((lease) => lease.window),
    ]

    mounted = entry.mount(container, radar.connection("empty"), { view: "timeline" })
    await until(
      "quiet Flow with expanded details",
      () =>
        button("Collapse details") !== null &&
        Boolean(container.textContent?.includes("No recent activity in this view.")),
    )
    expect(container.querySelector('[data-view="flow"]')).not.toBeNull()
    expect(container.textContent).toContain("No recent activity in this view.")
    button("Collapse details")!.click()
    expect(mounted.preferences().details.flow.open).toBe(false)
    mounted.update({ details: { flow: { ...mounted.preferences().details.flow, size: 0.31 } } })
    const saved = mounted.preferences()
    mounted.dispose()
    await until("empty owner retired", () => radar.service.size === 0)

    radar.seedSessions("worker", 0, 85)
    radar.seedSessions("architect", 0, 85)
    mounted = entry.mount(container, radar.connection("small"), saved, (id, owner) =>
      workerOpens.push([id, owner]),
    )
    await until("saved Flow collapse", () => button("Expand details") !== null)
    expect(
      container
        .querySelector<HTMLElement>(".lazers-details")
        ?.style.getPropertyValue("--details-size"),
    ).toBe("0.31")
    mounted.update({ view: "monitor", showIdle: true })
    await until(
      "both first pages plus out-of-window workers",
      () =>
        pages().includes("assignments: 40 shown") &&
        rows().includes("worker-84") &&
        rows().includes("architect-84") &&
        detailBudget().join() === "80,80,40,80",
      () => ({
        pages: pages(),
        rows: rows().slice(0, 10),
        leases: detailBudget(),
        status: container.querySelector('[role="status"]')?.textContent,
      }),
    )
    const expectedBudget = detailBudget()
    container.querySelector<HTMLButtonElement>('[data-session-id="worker-84"]')!.click()
    await until(
      "selected worker has one attempt and bounded history",
      () =>
        leases("radar.attempt").length === 1 &&
        leases("radar.history").some((item) => item.window === 256),
    )
    button("Collapse details")!.click()
    await until(
      "collapse releases selected worker detail",
      () => leases("radar.attempt").length === 0 && detailBudget().join() === expectedBudget.join(),
    )
    expect(button("Previous sessions")?.disabled).toBe(true)
    button("Next assignments")!.click()
    await until(
      "second assignment page only",
      () => rows().includes("worker-44") && !rows().includes("worker-84"),
    )
    const middleAssignmentRows = rows().filter((id) => id?.startsWith("worker-"))
    button("Next assignments")!.click()
    await until("short assignment tail", () => rows().includes("worker-0"))
    button("Previous assignments")!.click()
    await until(
      "short tail returns to the same assignment page",
      () =>
        JSON.stringify(rows().filter((id) => id?.startsWith("worker-"))) ===
        JSON.stringify(middleAssignmentRows),
      () => ({ pages: pages(), workers: rows().filter((id) => id?.startsWith("worker-")) }),
    )
    expect(rows()).toContain("architect-84")
    expect(button("Previous sessions")?.disabled).toBe(true)
    button("Next sessions")!.click()
    await until(
      "second session page only",
      () => rows().includes("architect-44") && !rows().includes("architect-84"),
    )
    expect(rows()).toContain("worker-44")
    button("Previous assignments")!.click()
    await until("assignment anchor returns", () => rows().includes("worker-84"))
    expect(rows()).toContain("architect-44")

    radar.seedSessions("worker", 85, 85)
    radar.seedSessions("architect", 85, 85)
    mounted.setConnection(radar.connection("large"))
    await until(
      "new owner paged without growing detail leases",
      () =>
        rows().includes("worker-169") &&
        rows().includes("architect-169") &&
        detailBudget().join() === expectedBudget.join() &&
        [...radar.opened.values()].every((item) => item.epoch === "large"),
    )
    expect(leases("radar.steps").every((item) => item.window === 18)).toBe(true)
    expect(leases("radar.sessions").every((item) => item.window === 1 || item.window === 40)).toBe(
      true,
    )
    await radar.addDuplicate("worker-169")
    mounted.setConnection(radar.connection("both", true))
    const duplicate = '[data-session-id="worker-169"]'
    await until(
      "same session ID from both exact owners",
      () => container.querySelectorAll(duplicate).length === 2,
    )
    container
      .querySelector<HTMLButtonElement>(
        `${duplicate}[data-session-owner="${radar.secondDirectory}"]`,
      )!
      .click()
    button("Session actions")!.click()
    const reveal = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
      (item) => item.textContent === "Open worker",
    )
    reveal!.click()
    expect(workerOpens).toEqual([["worker-169", radar.secondDirectory]])
    expect(leases("radar.attempt")).toHaveLength(0)
    mounted.update({ view: "map" })
    expect(container.querySelector('[data-view="map"]')).not.toBeNull()
    expect(container.textContent).toContain("Architects")
    mounted.update({ view: "lifecycle" })
    await until(
      "lifecycle reads real plans and renders the picker",
      () =>
        leases("tasks.plans").length === 1 &&
        container.querySelector(".lazers-radar-pickers") !== null,
    )
    await until("monitor leases retired", () => leases("radar.steps").length === 0)
    mounted.setVisible(false)
    await until(
      "hidden surface retires all streams",
      () => radar.service.size === 0 && radar.opened.size === 0,
    )
    expect(container.childElementCount).toBe(0)
  } finally {
    mounted?.dispose()
    await radar.dispose()
    await rm(directory, { recursive: true, force: true })
    await dom.happyDOM.close()
    for (const [name, value] of previous)
      if (value) Object.defineProperty(globalThis, name, value)
      else Reflect.deleteProperty(globalThis, name)
  }
})

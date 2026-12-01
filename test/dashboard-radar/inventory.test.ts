import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import { build } from "vite"
import solid from "vite-plugin-solid"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type * as InventoryEntry from "./inventory-entry.tsx"

test("Radar inventory controls navigate each source independently", async () => {
  const dom = new Window({ url: "http://localhost" })
  for (const name of [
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
  ]) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: (dom as unknown as Record<string, unknown>)[name],
    })
  }
  const directory = await mkdtemp(join(tmpdir(), "radar-inventory-"))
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
    dom.document.body.append(container as never)
    const slides: Array<[string, number]> = []
    const dispose = entry.mount(container, slides)
    expect(container.querySelector('[aria-label="Radar inventory pages"]')?.textContent).toContain(
      "assignments: 40 shown",
    )
    expect(
      (container.querySelector('[aria-label="Previous sessions"]') as HTMLButtonElement).disabled,
    ).toBe(true)
    ;(container.querySelector('[aria-label="Next assignments"]') as HTMLButtonElement).click()
    ;(container.querySelector('[aria-label="Next sessions"]') as HTMLButtonElement).click()
    expect(slides).toEqual([
      ["assignments", 40],
      ["sessions", 40],
    ])
    dispose()
  } finally {
    await rm(directory, { recursive: true, force: true })
    await dom.happyDOM.close()
  }
})

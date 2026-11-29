import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "vite"
import solid from "vite-plugin-solid"
import type { mount as mountScope } from "./entry.tsx"

test("pinned scope, proven fallback and selectable integration render as visible text", async () => {
  const dom = new Window()
  const names = [
    "window",
    "document",
    "Node",
    "Element",
    "HTMLElement",
    "Document",
    "DocumentFragment",
    "Text",
    "Event",
    "requestAnimationFrame",
  ] as const
  const previous = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name))
  try {
    for (const name of names)
      Object.defineProperty(globalThis, name, {
        configurable: true,
        value: name === "requestAnimationFrame" ? dom.requestAnimationFrame.bind(dom) : dom[name],
      })
    const outDir = fileURLToPath(
      new URL("../../../node_modules/.cache/scope-presentation", import.meta.url),
    )
    await build({
      configFile: false,
      logLevel: "silent",
      plugins: [solid()],
      resolve: { conditions: ["browser", "development", "module"] },
      build: {
        outDir,
        emptyOutDir: true,
        minify: false,
        target: "esnext",
        lib: {
          entry: fileURLToPath(new URL("./entry.tsx", import.meta.url)),
          formats: ["es"],
          fileName: "entry",
        },
        rolldownOptions: { output: { codeSplitting: false } },
      },
    })
    const { mount } = (await import(pathToFileURL(`${outDir}/entry.js`).href)) as {
      mount: typeof mountScope
    }
    let selected = ""
    let direction = 0
    const root = dom.document.createElement("div")
    dom.document.body.append(root)
    const dispose = mount(
      root as unknown as HTMLElement,
      (value) => {
        selected = value
      },
      (n) => {
        direction = n
      },
    )
    expect(root.querySelector('[aria-label="Pinned comparison scope"]')?.textContent).toContain(
      "attempt source · aaaaaaa → bbbbbbb",
    )
    expect(root.textContent).toContain("Plan home fallback · no registered target")
    const select = root.querySelector("select")!
    expect(select.options[0]?.textContent).toBe("Landed · 12345678")
    select.dispatchEvent(new dom.Event("change"))
    expect(selected).toBe("one")
    select.selectedIndex = 0
    select.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }))
    expect(direction).toBe(1)
    dispose()
  } finally {
    names.forEach((name, index) => {
      const descriptor = previous[index]
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else delete (globalThis as unknown as Record<string, unknown>)[name]
    })
    dom.close()
  }
}, 120000)

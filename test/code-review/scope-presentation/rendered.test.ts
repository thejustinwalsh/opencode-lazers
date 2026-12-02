import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import { fileURLToPath, pathToFileURL } from "node:url"
import { readFileSync } from "node:fs"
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
    const root = dom.document.createElement("div")
    dom.document.body.append(root)
    const css = dom.document.createElement("style")
    css.textContent = readFileSync(
      fileURLToPath(new URL("../../../src/code-review/ui/panel.css", import.meta.url)),
      "utf8",
    )
    dom.document.head.append(css)
    const comparison = {
      available: true,
      identity: {
        projectID: "project",
        taskID: "task",
        planID: "plan",
        mode: "plan",
        comparisonID: "c".repeat(64),
        baseRevision: "a".repeat(40),
        headRevision: "b".repeat(40),
      },
      planContext: {},
    } as Parameters<typeof mount>[1]
    const integration = {
      id: "22222222-2222-4222-8222-222222222222",
      taskID: "task",
      target: { branch: "界".repeat(200), id: "target" },
      targetBeforeRevision: "a".repeat(40),
      targetAfterRevision: "b".repeat(40),
      attemptID: "attempt-full-identifier",
      sourceArtifactRevision: "c".repeat(40),
      sourceBaseRevision: "d".repeat(40),
      sourceWorkspaceID: "workspace-complete",
      batch: { batchID: "batch-full", taskIDs: ["task", "other"] },
      lineage: "proven",
    } as Parameters<typeof mount>[2][number]
    const other = {
      ...integration,
      id: "22222222-2222-4222-8222-222222222223",
      targetBeforeRevision: "e".repeat(40),
      targetAfterRevision: "f".repeat(40),
      target: {
        ...integration.target!,
        pullRequest: {
          number: 123456789012345,
          id: "pr",
          url: "https://example.test",
          title: null,
        },
      },
    }
    const view = mount(root as unknown as HTMLElement, comparison, [integration, other])
    const initialScope = root.querySelector('[aria-label="Pinned comparison scope"]')!
    expect(initialScope.querySelector("summary")?.textContent).toBe("aaaaaaa → bbbbbbb")
    expect(initialScope.textContent).toContain("plan source")
    await view.resolve({ taskID: "wrong" })
    expect(root.textContent).not.toContain("Plan home fallback")
    await view.resolve({ planID: "wrong" })
    expect(root.textContent).not.toContain("Plan home fallback")
    await view.resolve({ outdated: true })
    expect(root.textContent).not.toContain("Plan home fallback")
    await view.resolve({ loading: true })
    expect(root.textContent).toContain("resolving")
    await view.resolve({ error: "target failed" })
    expect(root.textContent).toContain("target failed")
    expect(root.textContent).not.toContain("Plan home fallback")
    const target = {
      id: "target",
      projectID: "project",
      branch: "feature/registered",
      baseRevision: "a".repeat(40),
      pullRequest: null,
    } as NonNullable<Parameters<typeof view.resolve>[0]["target"]>
    await view.resolve({ target: { ...target, baseRevision: "d".repeat(40) } })
    expect(root.textContent).toContain("differs from this pinned")
    expect(root.textContent).not.toContain("Plan home fallback")
    await view.resolve({ target })
    expect(root.textContent).toContain("feature/registered")
    await view.resolve({})
    expect(root.textContent).toContain("Plan home fallback · no registered target")
    const select = root.querySelector("select")!
    expect(select.options[1]?.textContent).not.toBe(select.options[2]?.textContent)
    expect(
      Array.from(select.options).every(
        (option) => Array.from(option.textContent ?? "").length <= 64,
      ),
    ).toBe(true)
    select.value = other.id
    select.dispatchEvent(new dom.Event("change"))
    expect(view.selected()).toBe(other.id)
    const scope = root.querySelector('[aria-label="Pinned comparison scope"]')!
    expect(scope.hasAttribute("open")).toBe(false)
    expect(scope.querySelector("summary")?.textContent).toBe("eeeeeee → fffffff")
    expect(scope.textContent).toContain("Landed target · plan")
    select.selectedIndex = select.options.length - 1
    select.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }))
    expect(view.slides()).toBe(1)
    expect(select.value).toBe(other.id)
    expect(select.options[0]?.value).toBe(other.id)
    expect(root.textContent).toContain("eeeeeee → fffffff")
    select.selectedIndex = 0
    select.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }))
    expect(view.slides()).toBe(0)
    expect(select.value).toBe(other.id)
    expect(select.options[2]?.value).toBe(other.id)
    select.value = ""
    select.dispatchEvent(new dom.Event("change"))
    for (const [mode, base, head] of [
      ["task", "1", "2"],
      ["attempt", "3", "4"],
      ["plan", "a", "b"],
    ] as const) {
      view.setSource({
        ...comparison,
        identity: {
          ...comparison.identity,
          mode,
          baseRevision: base.repeat(40),
          headRevision: head.repeat(40),
        },
      })
      const scope = root.querySelector('[aria-label="Pinned comparison scope"]')!
      expect(scope.querySelector("summary")?.textContent).toBe(
        `${base.repeat(7)} → ${head.repeat(7)}`,
      )
      expect(scope.textContent).toContain(`${mode} source`)
    }
    select.value = integration.id
    select.dispatchEvent(new dom.Event("change"))
    for (const fact of [
      integration.attemptID,
      integration.sourceArtifactRevision,
      integration.sourceBaseRevision,
      integration.sourceWorkspaceID,
      "batch-full",
      "not exclusive authorship",
    ])
      expect(root.textContent).toContain(fact!)
    for (const width of [360, 420]) {
      root.style.width = `${width}px`
      const target = root.querySelector(".lz-review-target")!
      expect(dom.getComputedStyle(target).whiteSpace).toBe("normal")
      expect(dom.getComputedStyle(target).overflowWrap).toBe("anywhere")
      expect(select.style.maxWidth).toBe("")
      expect(dom.getComputedStyle(select).maxWidth).toBe("min(352px, 100%)")
    }
    expect(
      root.querySelector('[aria-label="Plan and pull request scope"]')?.getAttribute("title"),
    ).not.toContain("follows the selected")
    view.dispose()
  } finally {
    names.forEach((name, index) => {
      const descriptor = previous[index]
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else delete (globalThis as unknown as Record<string, unknown>)[name]
    })
    dom.close()
  }
}, 120000)

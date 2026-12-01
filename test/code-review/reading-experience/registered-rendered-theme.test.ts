import { afterEach, describe, expect, test } from "bun:test"
import { Window } from "happy-dom"
import { rmSync } from "node:fs"
import type { CodeReviewFixtureResources } from "../../../src/code-review/analysis/test-fixture.ts"
import { ReviewSession } from "../../../src/code-review/ui/session.ts"
import { toLineDiff } from "../../../src/code-review/ui/renderer/structural.ts"
import type { ReviewItem } from "../../../src/code-review/ui/renderer/code-view.tsx"
import {
  findingAnnotations,
  type ReviewAnnotation,
} from "../../../src/code-review/ui/findings/annotations.ts"
import { findingAnnotationButton } from "../../../src/code-review/ui/findings/annotation-button.ts"
import { createRegisteredReadingFixture } from "./registered-fixture.ts"
import { complexityFile, createShippedFindingFixture } from "../findings/fixture.ts"

const resources: CodeReviewFixtureResources = { roots: [], repositories: [] }

afterEach(() => {
  for (const repository of resources.repositories.splice(0)) repository.close()
  for (const root of resources.roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function installDOM(dom: InstanceType<typeof Window>) {
  const names = [
    "window",
    "document",
    "HTMLElement",
    "Element",
    "Node",
    "SVGElement",
    "ShadowRoot",
    "customElements",
    "MutationObserver",
    "CSSStyleSheet",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "ResizeObserver",
    "CSS",
  ] as const
  const previous = new Map<string, PropertyDescriptor | undefined>()
  for (const name of names) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    const value =
      name === "window"
        ? dom
        : name === "document"
          ? dom.document
          : name === "getComputedStyle"
            ? dom.getComputedStyle.bind(dom)
            : dom[name]
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value,
    })
  }
  return () => {
    for (const [name, descriptor] of previous)
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    dom.happyDOM.abort()
  }
}

async function buildRenderedItems(resources: CodeReviewFixtureResources) {
  const { comparison, transport } = await createRegisteredReadingFixture(resources)
  const session = new ReviewSession(transport, comparison, new AbortController().signal)
  const built = new Map<string, ReviewItem>()
  session.onItem = (item) => built.set(item.id, item)
  await session.load()
  for (const path of ["src/z-feature.ts", "src/created.ts", "src/deleted.ts"])
    await session.ensure(path)

  const fallbackPath = "src/fallback.ts"
  const fallback: ReviewItem = {
    id: fallbackPath,
    type: "diff",
    fileDiff: toLineDiff(fallbackPath, undefined, {
      base: "const unchanged = 1\n",
      head: "const unchanged = 2\n",
    }),
    version: 1,
  }
  return {
    session,
    fallbackPath,
    items: [
      built.get("src/z-feature.ts")!,
      built.get("src/created.ts")!,
      built.get("src/deleted.ts")!,
      fallback,
    ],
  }
}

function setHostPalette(dom: InstanceType<typeof Window>, palette: "default" | "midnight") {
  const tokens =
    palette === "default"
      ? {
          "--background-base": "#202020",
          "--text-base": "#eeeeee",
          "--syntax-variable": "#bdbdbd",
        }
      : {
          "--background-base": "#0c1723",
          "--text-base": "#d5e8ff",
          "--syntax-variable": "#9eb7ff",
        }
  for (const [name, value] of Object.entries(tokens))
    dom.document.documentElement.style.setProperty(name, value)
}

async function waitForRenderedItems(
  view: { getRenderedItems(): Array<{ id: string }> },
  count: number,
) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (view.getRenderedItems().length >= count) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe("registered reading experience in Pierre shadow roots", () => {
  test("renders structural marks, context and fallbacks under inherited host tokens", async () => {
    const { session, fallbackPath, items } = await buildRenderedItems(resources)
    const shipped = await createShippedFindingFixture(resources)
    const { findings } = await shipped.read({ provider: "cccc" })
    const fact = findings.find((row) => row.location.source.path === complexityFile)!
    expect(fact).toBeDefined()
    const { resolver } = shipped.fixture
    const signal = new AbortController().signal
    const [base, head] = await Promise.all(
      (["base", "head"] as const).map((side) =>
        resolver.structuralSourceText(
          resolver.sourceIdentity(shipped.comparison, side, complexityFile),
          signal,
        ),
      ),
    )
    items.push({
      id: complexityFile,
      type: "diff",
      version: 1,
      fileDiff: toLineDiff(complexityFile, undefined, { base: base!, head: head! }),
      annotations: findingAnnotations([fact]),
    })
    let selectedFinding: string | undefined

    const dom = new Window({ url: "https://review.localhost" })
    const restoreDOM = installDOM(dom)
    setHostPalette(dom, "default")
    const theme = await import("../../../src/code-review/ui/renderer/theme.ts")
    theme.registerHostSyntaxTheme()
    const { CodeView } = await import("@pierre/diffs")
    const options = (
      mode: "light" | "dark",
    ): import("@pierre/diffs").CodeViewOptions<ReviewAnnotation, undefined> => ({
      theme: { dark: theme.HOST_SYNTAX_THEME, light: theme.HOST_SYNTAX_THEME },
      themeType: mode,
      preferredHighlighter: "shiki-js" as const,
      diffStyle: "unified" as const,
      diffIndicators: "none" as const,
      lineDiffType: "none" as const,
      hunkSeparators: "line-info" as const,
      expansionLineCount: 20,
      overflow: "scroll" as const,
      stickyHeaders: true,
      overscrollSize: 5000,
      enableLineSelection: true,
      unsafeCSS: theme.reviewShadowCSS(mode),
      renderAnnotation: ({ metadata }) =>
        "finding" in metadata
          ? findingAnnotationButton(metadata.finding, () => {
              selectedFinding = metadata.finding.id
            })
          : undefined,
      layout: { paddingTop: 0, paddingBottom: 0, gap: 0 },
      itemMetrics: { lineHeight: 18, diffHeaderHeight: 32, hunkSeparatorHeight: 22, spacing: 0 },
    })
    const view = new CodeView<ReviewAnnotation, undefined>(options("dark"))
    const host = dom.document.createElement("div")
    host.style.height = "700px"
    for (const [name, value] of Object.entries(theme.bridgeStyle("dark", "monospace")))
      host.style.setProperty(name, value)
    dom.document.body.append(host)

    try {
      view.setup(host as unknown as HTMLElement)
      view.setItems(items)
      view.render(true)
      await waitForRenderedItems(view, items.length)

      const rendered = view.getRenderedItems()
      expect(rendered.map((item) => item.id)).toEqual(items.map((item) => item.id))
      const findingButton = rendered
        .find((item) => item.id === complexityFile)
        ?.element?.querySelector<HTMLButtonElement>("button.lz-review-section-button")
      expect(findingButton?.textContent).toContain("cccc · complexity.increased")
      findingButton?.click()
      expect(selectedFinding).toBe(fact.id)
      for (const item of rendered)
        item.element.toggleAttribute(theme.FALLBACK_ATTRIBUTE, item.id === fallbackPath)

      const structural = rendered.find((item) => item.id === "src/z-feature.ts")!.element
        .shadowRoot!
      const created = rendered.find((item) => item.id === "src/created.ts")!.element.shadowRoot!
      const deleted = rendered.find((item) => item.id === "src/deleted.ts")!.element.shadowRoot!
      const lineFallback = rendered.find((item) => item.id === fallbackPath)!.element
      expect(structural.querySelectorAll("[data-diff-span]").length).toBeGreaterThan(0)
      expect(structural.querySelectorAll('[data-line-type="context"]').length).toBeGreaterThan(0)
      expect(created.querySelectorAll("[data-diff-span]")).toHaveLength(0)
      expect(deleted.querySelectorAll("[data-diff-span]")).toHaveLength(0)
      expect(lineFallback.hasAttribute(theme.FALLBACK_ATTRIBUTE)).toBe(true)

      const rules = structural.querySelector("style[data-unsafe-css]")?.textContent ?? ""
      expect(rules).toContain(":host(:not([data-lz-review-fallback]))")
      expect(rules).toContain("var(--diffs-token-dark")
      expect(rules).toContain("clamp(0.72, l, 1)")
      expect(host.style.getPropertyValue("--lz-review-fg")).toBe("var(--text-base)")
      expect(rules).toContain("var(--lz-review-selection)")

      setHostPalette(dom, "midnight")
      expect(dom.document.documentElement.style.getPropertyValue("--background-base")).toBe(
        "#0c1723",
      )
      expect(dom.document.documentElement.style.getPropertyValue("--text-base")).toBe("#d5e8ff")
      expect(host.style.getPropertyValue("--lz-review-bg")).toBe("var(--background-base)")
      expect(host.style.getPropertyValue("--lz-review-fg")).toBe("var(--text-base)")
      expect(structural.querySelector("[data-line] span")?.getAttribute("style")).toContain(
        "var(--syntax-",
      )
      view.setOptions(options("light"))
      view.render(true)
      expect(structural.querySelector("style[data-unsafe-css]")?.textContent).toContain(
        "clamp(0, l, 0.56)",
      )
      view.setOptions(options("dark"))
      view.render(true)
      expect(structural.querySelector("style[data-unsafe-css]")?.textContent).toContain(
        "clamp(0.72, l, 1)",
      )

      dom.document.documentElement.style.setProperty("--text-base", "#334455")
      dom.document.documentElement.style.setProperty("--syntax-variable", "#445566")
      expect(host.style.getPropertyValue("--lz-review-fg")).toBe("var(--text-base)")
      expect(structural.querySelector("[data-line] span")?.getAttribute("style")).toContain(
        "var(--syntax-",
      )
    } finally {
      view.cleanUp()
      session.dispose()
      restoreDOM()
    }
  })
})

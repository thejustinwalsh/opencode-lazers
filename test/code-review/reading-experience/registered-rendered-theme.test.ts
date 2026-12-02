import { afterEach, describe, expect, test } from "bun:test"
import { Window } from "happy-dom"
import { rmSync } from "node:fs"
import { readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "vite"
import solid from "vite-plugin-solid"
import {
  CodeReview,
  CodeReviewSectionPageSchema,
  type CodeReviewSectionPage,
} from "../../../src/code-review/contract.ts"
import type { CodeReviewFixtureResources } from "../../../src/code-review/analysis/test-fixture.ts"
import { CodeReviewIntegrations } from "../../../src/code-review/integrations/contract.ts"
import type { ReviewRequest } from "../../../src/code-review/ui/model/anchor.ts"
import { ReviewSession } from "../../../src/code-review/ui/session.ts"
import { toLineDiff } from "../../../src/code-review/ui/renderer/structural.ts"
import type { ReviewItem } from "../../../src/code-review/ui/renderer/code-view.tsx"
import type { ReviewAnnotation } from "../../../src/code-review/ui/findings/annotations.ts"
import { createRegisteredReadingFixture } from "./registered-fixture.ts"
import { createShippedFindingFixture } from "../findings/fixture.ts"
import {
  setupNativeConsumers,
  type NativeConsumerResources,
} from "../consumer-integration/native-consumers.ts"
import { bindHostRuntime } from "../../../src/streams/host-source.ts"
import { reviewFindingsReader } from "../../../src/code-review/findings/read.ts"

const resources: CodeReviewFixtureResources = { roots: [], repositories: [] }
const consumers: NativeConsumerResources = { pools: [], streamServices: [] }
const unbind: (() => void)[] = []

afterEach(async () => {
  for (const service of consumers.streamServices.splice(0)) service.dispose()
  for (const close of unbind.splice(0)) close()
  for (const pool of consumers.pools.splice(0)) await pool.close()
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
      for (const item of rendered)
        item.element.toggleAttribute(theme.FALLBACK_ATTRIBUTE, item.id === fallbackPath)

      const structural = rendered.find((item) => item.id === "src/z-feature.ts")!.element
        .shadowRoot!
      const created = rendered.find((item) => item.id === "src/created.ts")!.element.shadowRoot!
      const deleted = rendered.find((item) => item.id === "src/deleted.ts")!.element.shadowRoot!
      const lineFallback = rendered.find((item) => item.id === fallbackPath)!.element
      for (let attempt = 0; attempt < 200; attempt++) {
        if (
          structural
            .querySelector("[data-line] span")
            ?.getAttribute("style")
            ?.includes("var(--syntax-")
        )
          break
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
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

async function waitFor<T>(description: string, value: () => T | undefined) {
  for (let attempt = 0; attempt < 1_500; attempt++) {
    const current = value()
    if (current) return current
    await Bun.sleep(10)
  }
  throw new Error(`Did not observe ${description}`)
}

function delayIndexSections(client: ReturnType<typeof setupNativeConsumers>["client"]) {
  const release = Promise.withResolvers<void>()
  let withheld:
    { page: CodeReviewSectionPage; sections: CodeReviewSectionPage["sections"] } | undefined
  return {
    withheld: () => withheld,
    release: () => release.resolve(),
    client: {
      rpc(contract: unknown) {
        const methods = client.rpc(contract)
        if ((contract as { id: string }).id !== CodeReview.id) return methods
        return new Proxy(methods as Record<string, (request: unknown) => Promise<unknown>>, {
          get(target, method: string) {
            const call = target[method]
            if (method !== "sections") return call
            return async (request: { path: string }) => {
              if (request.path !== "src/index.ts") return call!(request)
              const page = CodeReviewSectionPageSchema.parse(await call!(request))
              const sections = page.sections.filter((section) => section.baseRange?.startLine !== 1)
              withheld = { page, sections }
              await release.promise
              return { ...page, sections }
            }
          },
        })
      },
    },
  }
}

test("a rendered base finding stays selected when late sections omit its line", async () => {
  const { fixture } = await createShippedFindingFixture(resources)
  const { client, withheld, release } = delayIndexSections(
    setupNativeConsumers(fixture, consumers).client,
  )
  unbind.push(
    bindHostRuntime(fixture.projectDirectory, {
      reviewFindings: reviewFindingsReader(fixture.resolver),
    }),
  )
  const root = fileURLToPath(new URL("../../..", import.meta.url))
  const outDir = join(root, "node_modules/.cache/registered-findings-panel")
  const dom = new Window({ url: "https://review.localhost" })
  Object.assign(dom, { structuredClone })
  let dispose: (() => void) | undefined
  try {
    await build({
      configFile: false,
      root,
      logLevel: "silent",
      plugins: [solid()],
      resolve: { conditions: ["browser", "development", "module"] },
      build: {
        outDir,
        minify: false,
        lib: {
          entry: fileURLToPath(new URL("./findings-panel-entry.tsx", import.meta.url)),
          name: "FindingsFixture",
          formats: ["iife"],
          fileName: "findings",
        },
      },
    })
    dom.eval(await readFile(join(outDir, "findings.iife.js"), "utf8"))
    const host = dom as unknown as {
      mountFindings(input: {
        client: typeof client
        projectDirectory: string
        taskID: string
        request: ReviewRequest
      }): { dispose(): void; updateReadingPosition(topPath: string): void }
    }
    dispose = host.mountFindings({
      client,
      projectDirectory: fixture.projectDirectory,
      taskID: fixture.taskID,
      request: { mode: "attempt", attemptID: fixture.secondAttemptID },
    }).dispose
    const disclosure = await waitFor(
      "Findings disclosure",
      () =>
        dom.document.querySelector<InstanceType<typeof dom.HTMLButtonElement>>(
          ".lz-review-findings > button",
        ) ?? undefined,
    )
    disclosure.click()
    const removal = await waitFor("export removal finding", () =>
      [...dom.document.querySelectorAll('[aria-label="Advisory review findings"] details')].find(
        (entry) => entry.querySelector("summary")?.textContent?.includes("declaration was removed"),
      ),
    )
    expect(dom.document.querySelector(".lz-review-selection-title")).toBeNull()
    removal.querySelector("summary")!.click()
    const action = removal.querySelector("button")!
    expect(action.textContent).toBe("base · src/index.ts:1")
    action.click()
    const selected = await waitFor("base selection in Changes", () => {
      const notice = [...dom.document.querySelectorAll(".lz-review-notice")].find((entry) =>
        entry.textContent.includes("No location was applied"),
      )
      if (notice) throw new Error(notice.textContent)
      return dom.document.querySelector(".lz-review-selection-title")
    })
    expect(selected.textContent).toBe("index.ts · line 1 · before")
    const indexItems = () =>
      dom.document.querySelectorAll('[data-lz-review-source-path="src/index.ts"]')
    const selectedLine = () =>
      [...indexItems()]
        .map((item) =>
          item.shadowRoot?.querySelector(
            '[data-line="1"][data-selected-line][data-line-type="change-deletion"]',
          ),
        )
        .find((row) => row != null)
    const line = await waitFor("selected Pierre deletion", selectedLine)
    expect(line.textContent).toContain("export const legacy = 1")
    const { page, sections } = await waitFor("withheld index sections", withheld)
    expect(page).toMatchObject({ state: "ready", nextCursor: null })
    expect(sections.length).toBeGreaterThan(0)
    expect(sections.length).toBeLessThan(page.sections.length)
    // The jump is instant, but Pierre's pending-target bookkeeping needs three stable frames.
    for (let frame = 0; frame < 8; frame++)
      await new Promise<void>((resolve) => dom.requestAnimationFrame(() => resolve()))
    expect([...indexItems()].some((item) => item.querySelector("[data-lz-full-file]"))).toBe(false)
    release()
    const modeButton = () =>
      [...indexItems()]
        .map((item) =>
          item.querySelector<InstanceType<typeof dom.HTMLButtonElement>>(
            "button[data-lz-full-file]",
          ),
        )
        .find((button) => button != null)
    const mode = await waitFor("late section projection", modeButton)
    expect(selectedLine()?.textContent ?? "").toContain("export const legacy = 1")
    expect(mode.textContent).toBe("Show sections")
    expect(selected.isConnected).toBe(true)
    expect(removal.isConnected).toBe(true)
    mode.click()
    expect(modeButton()?.textContent).toBe("Show full file")
    expect(selectedLine()).toBeUndefined()
    dispose()
    dispose = undefined
    let planTargetReads = 0
    const plan = host.mountFindings({
      client: {
        rpc(contract) {
          const methods = client.rpc(contract) as Record<string, (...args: unknown[]) => unknown>
          if ((contract as { id: string }).id !== CodeReviewIntegrations.id) return methods
          return new Proxy(methods, {
            get(target, key: string) {
              if (key !== "planTarget") return target[key]
              return (...args: unknown[]) => {
                planTargetReads++
                return target[key]!(...args)
              }
            },
          })
        },
      },
      projectDirectory: fixture.projectDirectory,
      taskID: fixture.taskID,
      request: { mode: "plan" },
    })
    dispose = plan.dispose
    const scope = await waitFor("the resolved plan metadata", () => {
      const details = dom.document.querySelector(".lz-review-scope")
      return details?.textContent.includes("Plan home fallback") ? details : undefined
    })
    expect(scope.hasAttribute("open")).toBe(false)
    expect(scope.querySelector("summary")?.textContent).toMatch(/^[a-f0-9]{7} → [a-f0-9]{7}$/)
    const before = planTargetReads
    plan.updateReadingPosition("src/copy-c.ts")
    plan.updateReadingPosition("src/index.ts")
    for (let frame = 0; frame < 4; frame++)
      await new Promise<void>((resolve) => dom.requestAnimationFrame(() => resolve()))
    expect(planTargetReads).toBe(before)
    expect(dom.document.querySelector(".lz-review-scope")).toBe(scope)
  } finally {
    release()
    dispose?.()
    dom.happyDOM.abort()
    await rm(outDir, { recursive: true, force: true })
  }
})

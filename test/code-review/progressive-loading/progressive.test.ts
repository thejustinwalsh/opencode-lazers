import { expect, test } from "bun:test"
import { rmSync } from "node:fs"
import { readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { Window } from "happy-dom"
import { build } from "vite"
import solid from "vite-plugin-solid"
import type { CodeReviewFixtureResources } from "../../../src/code-review/analysis/test-fixture.ts"
import { ReviewSession } from "../../../src/code-review/ui/session.ts"
import type {
  ReviewCodeViewHandle,
  ReviewItem,
} from "../../../src/code-review/ui/renderer/code-view.tsx"
import { createRegisteredReadingFixture } from "../reading-experience/registered-fixture.ts"

const root = fileURLToPath(new URL("../../..", import.meta.url))
const outDir = join(root, "node_modules/.cache/progressive-loading")

test("verified source renders before delayed optional analysis and remains after enrichment", async () => {
  const resources: CodeReviewFixtureResources = { roots: [], repositories: [] }
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  let session: ReviewSession | undefined
  let dom: Window | undefined
  try {
    const { comparison, transport } = await createRegisteredReadingFixture(resources, {
      additionalFiles: 19,
    })
    session = new ReviewSession(
      {
        ...transport,
        async analysis(request, signal) {
          await gate
          signal.throwIfAborted()
          return transport.analysis?.(request, signal)
        },
      },
      comparison,
      new AbortController().signal,
    )
    await session.load()
    await build({
      configFile: false,
      root,
      logLevel: "silent",
      plugins: [solid()],
      resolve: { conditions: ["browser", "development", "module"] },
      build: {
        emptyOutDir: true,
        minify: false,
        outDir,
        target: "esnext",
        lib: {
          entry: fileURLToPath(new URL("./browser.tsx", import.meta.url)),
          name: "ProgressiveReview",
          formats: ["iife"],
          fileName: "progressive",
        },
      },
    })
    dom = new Window({ url: "https://review.localhost", width: 800, height: 600 })
    dom.eval(`
      const originalRect = HTMLElement.prototype.getBoundingClientRect;
      HTMLElement.prototype.getBoundingClientRect = function() {
        return this.getAttribute("role") === "region"
          ? {top: 0, bottom: 600, left: 0, right: 800, width: 800, height: 600, x: 0, y: 0, toJSON() {}}
          : originalRect.call(this);
      };
      Object.defineProperty(HTMLElement.prototype, "clientHeight", {
        configurable: true, get() { return this.getAttribute("role") === "region" ? 600 : 0; }
      });
      Element.prototype.scrollTo = function(options) {
        this.scrollTop = typeof options === "number" ? options : options.top || 0;
        this.dispatchEvent(new Event("scroll"));
      };
    `)
    Object.assign(dom, { __items: JSON.parse(JSON.stringify(session.items())) })
    dom.eval(await readFile(join(outDir, "progressive.iife.js"), "utf8"))
    const browser = dom as unknown as {
      __handle: ReviewCodeViewHandle
      __dispose(): void
      __setMounted(mounted: boolean): void
      __latest: ReviewItem[]
      __settled: number
    }
    const path = "src/z-feature.ts"
    const emissions: ReviewItem[] = []
    session.onItem = (item) => {
      if (item.id === path) emissions.push(item)
      browser.__handle.updateItem(item)
    }
    browser.__handle.scrollTo({ type: "item", id: path, behavior: "instant" })
    const loading = session.ensure(path)
    for (let i = 0; i < 200 && !emissions.length; i++)
      await new Promise((resolve) => setTimeout(resolve, 5))
    expect(emissions).toHaveLength(1)
    expect(session.view(path)).toMatchObject({ phase: "ready", engine: "line" })
    expect(session.textsOf(path)?.head).toContain("toLowerCase()")
    expect(emissions[0]?.fileDiff.additionLines.join("")).toContain("toLowerCase()")
    await new Promise((resolve) => setTimeout(resolve, 100))
    const sourceText = () => {
      const text: string[] = []
      const visit = (node: ParentNode) => {
        for (const element of node.querySelectorAll("*")) {
          if (element.shadowRoot) {
            text.push(element.shadowRoot.textContent ?? "")
            visit(element.shadowRoot)
          }
        }
      }
      visit(dom!.document as unknown as ParentNode)
      return text.join("\n")
    }
    expect(sourceText()).toContain("toLowerCase")
    browser.__latest = JSON.parse(JSON.stringify(session.currentItems()))
    browser.__setMounted(false)
    browser.__setMounted(true)
    browser.__handle.scrollTo({ type: "item", id: path, behavior: "instant" })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(sourceText()).toContain("toLowerCase")
    const target = "src/retained-09.ts"
    await session.ensureSource(target)
    expect(session.textsOf(target)?.head).toContain("retained9Line14")
    browser.__handle.scrollTo({ type: "item", id: target, align: "start", behavior: "instant" })
    // Enrichment is published while the jump is still pending in Pierre's next frame.
    release()
    await loading
    expect(emissions).toHaveLength(2)
    expect(emissions[1]?.fileDiff.additionLines.join("")).toContain("toLowerCase()")
    await new Promise((resolve) => setTimeout(resolve, 100))
    const targetTop = browser.__handle.topOf(target)
    expect(targetTop).toBeDefined()
    expect(Math.abs(browser.__handle.scrollTop() - targetTop!)).toBeLessThan(2)
    expect(sourceText()).toContain("retained9Line14")
    expect(browser.__settled).toBeGreaterThan(0)
    const settled = browser.__settled
    browser.__handle.scrollTo({ type: "item", id: path, align: "start" })
    browser.__handle
      .container()
      ?.dispatchEvent(new dom.PointerEvent("pointerdown", { bubbles: true }) as unknown as Event)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(browser.__handle.navigationPending()).toBe(false)
    expect(browser.__settled).toBe(settled)
    browser.__dispose()
  } finally {
    release()
    session?.dispose()
    if (dom) await dom.happyDOM.abort()
    await rm(outDir, { recursive: true, force: true })
    for (const repository of resources.repositories.splice(0)) repository.close()
    for (const path of resources.roots.splice(0)) rmSync(path, { recursive: true, force: true })
  }
})

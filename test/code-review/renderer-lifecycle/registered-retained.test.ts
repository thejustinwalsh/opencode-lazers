import { afterEach, describe, expect, test } from "bun:test"
import { Window } from "happy-dom"
import { readFile, rm } from "node:fs/promises"
import { rmSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "vite"
import solid from "vite-plugin-solid"
import type { CodeReviewFixtureResources } from "../../../src/code-review/analysis/test-fixture.ts"
import { ReviewSession } from "../../../src/code-review/ui/session.ts"
import { createRegisteredReadingFixture } from "../reading-experience/registered-fixture.ts"

const resources: CodeReviewFixtureResources = { roots: [], repositories: [] }
const repositoryRoot = fileURLToPath(new URL("../../..", import.meta.url))
const buildDirectory = join(repositoryRoot, "node_modules/.cache/renderer-lifecycle")

afterEach(() => {
  for (const repository of resources.repositories.splice(0)) repository.close()
  for (const root of resources.roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("retained Changes renderer lifecycle", () => {
  test("keeps 31 registered files' headers owned through redraws, pool, updates and reopen", async () => {
    const { comparison, transport } = await createRegisteredReadingFixture(resources, {
      additionalFiles: 19,
    })
    expect(comparison.fileCount).toBe(31)
    const session = new ReviewSession(transport, comparison, new AbortController().signal)
    await session.load()
    const paths = session.files().map((file) => file.path)
    const placeholders = session.items()
    await Promise.all(paths.map((path) => session.ensure(path)))
    const readyItems = session.items()
    expect(placeholders).toHaveLength(31)
    expect(readyItems).toHaveLength(31)
    expect(readyItems.every((item) => item.version !== undefined)).toBe(true)

    await build({
      configFile: false,
      root: repositoryRoot,
      logLevel: "silent",
      plugins: [solid()],
      resolve: { conditions: ["browser", "development", "module"] },
      build: {
        emptyOutDir: true,
        minify: false,
        outDir: buildDirectory,
        target: "esnext",
        lib: {
          entry: fileURLToPath(new URL("./browser-lifecycle.tsx", import.meta.url)),
          name: "RendererLifecycle",
          formats: ["iife"],
          fileName: "renderer-lifecycle",
        },
      },
    })

    const dom = new Window({ url: "https://review.localhost" })
    const errors: string[] = []
    dom.console.error = (...args: unknown[]) => {
      errors.push(
        args
          .map((argument) =>
            argument instanceof Error ? `${argument.name}: ${argument.message}` : String(argument),
          )
          .join(" "),
      )
    }
    Object.assign(dom, {
      __REVIEW_ITEMS: JSON.parse(JSON.stringify(placeholders)),
      __REVIEW_READY_ITEMS: JSON.parse(JSON.stringify(readyItems)),
      __REVIEW_PATHS: paths,
      __RENDERER_ERRORS: errors,
    })

    try {
      const bundle = await readFile(join(buildDirectory, "renderer-lifecycle.iife.js"), "utf8")
      dom.eval(bundle)
      const result = await (
        dom as unknown as {
          __RENDERER_RESULT: Promise<RendererLifecycleResult>
        }
      ).__RENDERER_RESULT

      expect(result.errors).toEqual([])
      expect(result.displayedIDs).toEqual(paths)
      expect(result.maxMountedItems).toBeLessThan(31)
      expect(result.initialClick).toBe(`attempt-a:${paths[0]}`)
      expect(result.updatedClick).toBe(`attempt-b:${paths[0]}`)
      expect(result.togetherClick).toBe(`attempt-c:${paths[0]}`)
      expect(result.selectionID).toBe(paths[0])
      expect(result.disposalsAfterRemove).toBe(true)
      expect(result.activeRootsAfterClose).toBe(0)
      expect(result.activeRootsAfterReopenClose).toBe(0)
      expect(result.emptyAfterClose).toBe(true)
    } finally {
      session.dispose()
      dom.happyDOM.abort()
      await rm(buildDirectory, { recursive: true, force: true })
    }
  })
})

type RendererLifecycleResult = {
  activeRootsAfterClose: number
  activeRootsAfterReopenClose: number
  displayedIDs: string[]
  disposalsAfterRemove: boolean
  emptyAfterClose: boolean
  errors: string[]
  initialClick: string | undefined
  maxMountedItems: number
  selectionID: string | undefined
  togetherClick: string | undefined
  updatedClick: string | undefined
}

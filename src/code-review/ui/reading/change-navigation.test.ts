import { describe, expect, test } from "bun:test"
import type { CodeViewScrollTarget } from "@pierre/diffs"
import type { ReviewFile } from "../model/files.ts"
import type { ReviewCodeViewHandle } from "../renderer/code-view.tsx"
import type { FileView, ReviewSession } from "../session.ts"
import { createChangeTraversal } from "./change-traversal.ts"
import { navigateReviewChange } from "./change-navigation.ts"
import { updateReadingNeighborhood } from "./neighborhood.ts"

function delayedTargetSession(files: ReviewFile[], targetPath: string, outsidePath?: string) {
  const phases = new Map<string, FileView>(
    files.map((file) => [file.path, { phase: file.path === targetPath ? "waiting" : "opaque" }]),
  )
  const loads = new Map<string, AbortController>()
  const pendingLoads = new Map<string, Promise<unknown>>()
  const targetController = new AbortController()
  let releaseFingerprint!: () => void
  const fingerprint = new Promise<void>((resolve) => (releaseFingerprint = resolve))
  let markFingerprintStarted!: () => void
  const fingerprintStarted = new Promise<void>((resolve) => (markFingerprintStarted = resolve))
  let targetLoad: Promise<void> | undefined

  if (outsidePath) {
    const outsideController = new AbortController()
    loads.set(outsidePath, outsideController)
    pendingLoads.set(outsidePath, new Promise(() => {}))
    phases.set(outsidePath, { phase: "loading" })
  }

  const session = {
    files: () => files,
    ensure(path: string) {
      if (path !== targetPath) return Promise.resolve()
      if (!targetLoad) {
        phases.set(path, { phase: "loading" })
        loads.set(path, targetController)
        targetLoad = fingerprint.then(() => {
          phases.set(path, {
            phase: "ready",
            engine: "line",
            added: 1,
            removed: 0,
            sectionState: "unavailable",
            regions: [{ side: "additions", line: 4, endLine: 4 }],
          })
        })
        pendingLoads.set(path, targetLoad)
        markFingerprintStarted()
      }
      return targetLoad
    },
    view(path: string) {
      return phases.get(path) ?? { phase: "opaque" as const }
    },
  } as unknown as ReviewSession
  const near = (ids: string[]) =>
    updateReadingNeighborhood({
      complete: true,
      ids,
      files,
      loads,
      pendingLoads,
      view: (path) => ({ phase: session.view(path).phase }),
      setWaiting: (path) => phases.set(path, { phase: "waiting" }),
      load: () => Promise.resolve(),
    })

  return {
    session,
    loads,
    pendingLoads,
    targetController,
    fingerprintStarted,
    releaseFingerprint,
    near,
  }
}

describe("bounded change traversal", () => {
  test("repeated controls advance through the current file and reverse", async () => {
    const regions = [10, 50, 90].map((line) => ({
      side: "additions" as const,
      line,
      endLine: line,
    }))
    const session = {
      files: () => [{ path: "a" }],
      view: () => ({ phase: "ready", regions }),
    } as unknown as ReviewSession
    const visited: number[] = []
    const handle = {
      scrollTo: (target: CodeViewScrollTarget) => {
        if (target.type === "line") visited.push(target.lineNumber)
      },
    } as ReviewCodeViewHandle
    let selection: import("../model/selection.ts").CodeSelection | undefined = {
      path: "a",
      side: "head",
      startLine: 100,
      endLine: 100,
    }
    const traversal = createChangeTraversal()
    for (const direction of [-1, -1, -1, -1, 1, 1, 1] as const)
      await traversal.step({
        session,
        handle,
        topPath: "a",
        selection,
        direction,
        isCurrent: () => true,
        onTarget: (next) => {
          selection = next
        },
      })
    expect(visited).toEqual([90, 50, 10, 50, 90])
  })

  test("chooses the nearest previous region and crosses sides in rendered order", async () => {
    const targets: CodeViewScrollTarget[] = []
    const regions = [
      { side: "additions" as const, line: 10, endLine: 10 },
      { side: "deletions" as const, line: 20, endLine: 25 },
      { side: "additions" as const, line: 22, endLine: 24 },
      { side: "additions" as const, line: 50, endLine: 50 },
      { side: "additions" as const, line: 90, endLine: 90 },
    ]
    const session = {
      files: () => [{ path: "a" }],
      view: () => ({ phase: "ready", regions }),
    } as unknown as ReviewSession
    const handle = {
      scrollTo: (target: CodeViewScrollTarget) => {
        targets.push(target)
      },
    } as ReviewCodeViewHandle
    for (const [side, line] of [
      ["head", 100],
      ["head", 90],
      ["head", 22],
    ] as const) {
      await navigateReviewChange({
        session,
        handle,
        currentPath: "a",
        selection: { path: "a", side, startLine: line, endLine: line },
        direction: -1,
        isCurrent: () => true,
      })
    }
    expect(
      targets.map((target) => target.type === "line" && [target.side, target.lineNumber]),
    ).toEqual([
      ["additions", 90],
      ["additions", 50],
      ["deletions", 20],
    ])
  })

  test("continues after a bounded scan instead of eagerly reading the whole comparison", async () => {
    const files = Array.from({ length: 40 }, (_, index) => ({
      path: `src/file-${index.toString().padStart(2, "0")}.ts`,
    })) as ReviewFile[]
    const currentPath = "src/current.ts"
    files.unshift({ path: currentPath } as ReviewFile)
    const loaded: string[] = []
    const targets: CodeViewScrollTarget[] = []
    const session = {
      files: () => files,
      ensure: async (path: string) => {
        loaded.push(path)
      },
      view: (path: string): FileView =>
        path === "src/file-20.ts"
          ? {
              phase: "ready",
              engine: "line",
              added: 1,
              removed: 0,
              sectionState: "unavailable",
              regions: [{ side: "additions", line: 8, endLine: 8 }],
            }
          : { phase: "opaque" },
    } as unknown as ReviewSession
    const handle = {
      scrollTo(target: CodeViewScrollTarget) {
        targets.push(target)
      },
    } as ReviewCodeViewHandle
    const input = {
      session,
      handle,
      topPath: currentPath,
      selection: undefined,
      direction: 1 as const,
      isCurrent: () => true,
    }

    const traversal = createChangeTraversal()
    await traversal.step(input)
    expect(loaded).toHaveLength(16)
    expect(targets).toHaveLength(0)

    await traversal.step(input)
    expect(loaded.slice(16)).toEqual([
      "src/file-16.ts",
      "src/file-17.ts",
      "src/file-18.ts",
      "src/file-19.ts",
      "src/file-20.ts",
    ])
    expect(targets.at(-1)).toMatchObject({
      type: "line",
      id: "src/file-20.ts",
      lineNumber: 8,
    })
  })

  test("reset fences a delayed target that stays inside the new reading neighborhood", async () => {
    const files = [
      "src/a-earlier.ts",
      "src/b-target.ts",
      "src/c-current.ts",
      "src/d-outside.ts",
    ].map((path) => ({ path })) as ReviewFile[]
    const fixture = delayedTargetSession(files, "src/b-target.ts", "src/d-outside.ts")
    const targets: CodeViewScrollTarget[] = []
    const handle = {
      scrollTo(target: CodeViewScrollTarget) {
        targets.push(target)
      },
    } as ReviewCodeViewHandle
    const input = {
      session: fixture.session,
      handle,
      topPath: "src/c-current.ts",
      selection: undefined,
      direction: -1 as const,
      // Like the old panel predicate: the comparison and renderer remain mounted.
      isCurrent: () => true,
    }
    const traversal = createChangeTraversal()
    const pending = traversal.step(input)
    await fixture.fingerprintStarted

    input.topPath = "src/a-earlier.ts"
    fixture.near(["src/a-earlier.ts"])
    traversal.reset()
    expect(fixture.loads.get("src/b-target.ts")).toBe(fixture.targetController)
    expect(fixture.targetController.signal.aborted).toBe(false)
    expect(fixture.pendingLoads.has("src/b-target.ts")).toBe(true)
    expect(fixture.loads.get("src/d-outside.ts")).toBeUndefined()

    fixture.releaseFingerprint()
    await pending
    expect(targets).toEqual([])
  })

  test("a newer competing step supersedes an older pending target", async () => {
    const files = ["src/a-earlier.ts", "src/b-target.ts", "src/c-current.ts"].map((path) => ({
      path,
    })) as ReviewFile[]
    const fixture = delayedTargetSession(files, "src/b-target.ts")
    const targets: CodeViewScrollTarget[] = []
    const handle = {
      scrollTo(target: CodeViewScrollTarget) {
        targets.push(target)
      },
    } as ReviewCodeViewHandle
    const traversal = createChangeTraversal()
    const current = {
      session: fixture.session,
      handle,
      topPath: "src/c-current.ts",
      selection: undefined,
      direction: -1 as const,
      isCurrent: () => true,
    }
    const earlier = { ...current, topPath: "src/a-earlier.ts", direction: 1 as const }

    const first = traversal.step(current)
    await fixture.fingerprintStarted
    const second = traversal.step(earlier)
    fixture.releaseFingerprint()
    await Promise.all([first, second])

    expect(targets).toHaveLength(1)
    expect(targets[0]).toMatchObject({ type: "line", id: "src/b-target.ts", lineNumber: 4 })
  })
})

describe("pure-deletion hunks from a reading position", () => {
  // Diff order: additions 5-6, a pure deletion (base 10-12) sitting before head line 9,
  // then additions 20. The reader's top row is head context line 8.
  const regions = [
    { side: "additions" as const, line: 5, endLine: 6, peer: 5 },
    { side: "deletions" as const, line: 10, endLine: 12, peer: 9 },
    { side: "additions" as const, line: 20, endLine: 20, peer: 23 },
  ]
  const run = async (direction: 1 | -1, line: number) => {
    const scrolled: CodeViewScrollTarget[] = []
    const result = await navigateReviewChange({
      session: {
        files: () => [{ path: "a.ts" }],
        view: () => ({
          phase: "ready",
          engine: "line",
          added: 3,
          removed: 3,
          sectionState: "ready",
          regions,
        }),
      } as unknown as ReviewSession,
      handle: { scrollTo: (target: CodeViewScrollTarget) => scrolled.push(target) } as never,
      currentPath: "a.ts",
      selection: { path: "a.ts", side: "head", startLine: line, endLine: line },
      direction,
      isCurrent: () => true,
    })
    return result.selection
  }
  test("Next from context stops at the deletion hunk below it", async () => {
    expect(await run(1, 8)).toEqual({ path: "a.ts", side: "base", startLine: 10, endLine: 12 })
  })
  test("Previous from context stops at the deletion hunk above it", async () => {
    expect(await run(-1, 15)).toEqual({ path: "a.ts", side: "base", startLine: 10, endLine: 12 })
  })
  test("context past the deletion still reaches the next addition", async () => {
    expect(await run(1, 15)).toEqual({ path: "a.ts", side: "head", startLine: 20, endLine: 20 })
  })
})

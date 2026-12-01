import { describe, expect, test } from "bun:test"
import type { CodeReviewComparison } from "../../contract.ts"
import type { ReviewNavigation } from "../state.ts"
import type { ReviewSession } from "../session.ts"
import type { ReviewCodeViewHandle } from "../renderer/code-view.tsx"
import { applyReviewTarget } from "./navigation.ts"
import type { ReviewFile } from "../model/files.ts"

const comparison = {
  identity: { comparisonID: "a".repeat(64) },
} as unknown as CodeReviewComparison
const file = {
  path: "src/file.ts",
  status: "modified",
  baseInventory: { path: "src/file.ts" },
  headInventory: { path: "src/file.ts" },
  base: { side: "base" },
  head: { side: "head" },
} as unknown as ReviewFile

function harness(
  input: {
    phase?: "ready" | "failed" | "opaque" | "unavailable"
    comparisonID?: string
    targetComparisonID?: string
    files?: ReviewFile[]
  } = {},
) {
  const selected: unknown[] = []
  const scrolled: unknown[] = []
  const notices: string[] = []
  const cleared: string[] = []
  let current = true
  let ensure = async () => {}
  const session = {
    comparison: {
      ...comparison,
      identity: {
        ...comparison.identity,
        comparisonID: input.comparisonID ?? comparison.identity.comparisonID,
      },
    },
    file: (path: string) => (path === file.path ? file : undefined),
    files: () => input.files ?? [file],
    ensure: async () => ensure(),
    view: () =>
      input.phase === "failed"
        ? { phase: "failed", error: "source read failed" }
        : input.phase === "opaque"
          ? { phase: "opaque" }
          : input.phase === "unavailable"
            ? { phase: "unavailable", reason: "inventory unavailable" }
            : {
                phase: "ready",
                engine: "line",
                added: 1,
                removed: 1,
                regions: [],
              },
    signal: new AbortController().signal,
  } as unknown as ReviewSession
  const handle = {
    select: (value: unknown) => selected.push(value),
    scrollTo: (value: unknown) => scrolled.push(value),
  } as unknown as ReviewCodeViewHandle
  return {
    input: {
      session,
      handle,
      target: {
        requestID: "request",
        path: file.path,
        side: "base",
        startLine: 4,
        endLine: 5,
        ...(input.targetComparisonID ? { comparisonID: input.targetComparisonID } : {}),
      } satisfies ReviewNavigation,
      isCurrent: () => current,
      clearTarget: () => cleared.push("clear"),
      notify: (message: string) => notices.push(message),
      select: (value: unknown) => selected.push(value),
    },
    selected,
    scrolled,
    notices,
    cleared,
    makeStale: () => (current = false),
    setEnsure: (next: () => Promise<void>) => (ensure = next),
  }
}

describe("Review navigation application", () => {
  test("applies pinned lines only after the file becomes ready", async () => {
    const test = harness()
    await applyReviewTarget(test.input)
    expect(test.selected).toHaveLength(2)
    expect(test.scrolled).toMatchObject([{ type: "range", id: file.path }])
    expect(test.cleared).toEqual(["clear"])
  })

  test("rejects stale comparison, unavailable text, and a late load", async () => {
    const outdated = harness({ targetComparisonID: "b".repeat(64) })
    await applyReviewTarget(outdated.input)
    expect(outdated.selected).toEqual([])
    expect(outdated.notices[0]).toContain("outdated")

    const unavailable = harness({ phase: "unavailable" })
    await applyReviewTarget(unavailable.input)
    expect(unavailable.selected).toEqual([])
    expect(unavailable.notices[0]).toContain("inventory unavailable")

    const late = harness()
    late.setEnsure(async () => {
      late.makeStale()
    })
    await applyReviewTarget(late.input)
    expect(late.selected).toEqual([])
  })

  test("resolves a real base side and scrolls only the lines included in a pinned range", async () => {
    const renamed = {
      ...file,
      path: "src/new.ts",
      headInventory: { ...file.headInventory, path: "src/new.ts" },
    }
    const replaced = {
      ...file,
      base: null,
      baseInventory: { ...file.baseInventory, path: "" },
    }
    const run = harness({ files: [replaced, renamed] })
    await applyReviewTarget({
      ...run.input,
      target: { ...run.input.target, startChar: 2, endChar: 0 },
    })
    expect(run.scrolled).toMatchObject([
      { id: renamed.path, range: { start: 4, end: 4, side: "deletions" } },
    ])
    expect(run.selected[1]).toEqual({
      path: renamed.path,
      side: "base",
      startLine: 4,
      endLine: 5,
      startChar: 2,
      endChar: 0,
    })
  })
})

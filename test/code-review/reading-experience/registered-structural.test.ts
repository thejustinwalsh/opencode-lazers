import { afterEach, describe, expect, test } from "bun:test"
import { rmSync } from "node:fs"
import type { CodeReviewStructuralResult } from "../../../src/code-review/contract.ts"
import type { CodeViewScrollTarget } from "@pierre/diffs"
import { ReviewSession } from "../../../src/code-review/ui/session.ts"
import type {
  ReviewItem,
  ReviewCodeViewHandle,
} from "../../../src/code-review/ui/renderer/code-view.tsx"
import { navigateReviewChange } from "../../../src/code-review/ui/reading/change-navigation.ts"
import { matchingStructuralAnalysis } from "../../../src/code-review/ui/reading/analysis.ts"
import type { FileAnalysis } from "../../../src/code-review/ui/transport.ts"
import { createRegisteredReadingFixture, pinnedPair } from "./registered-fixture.ts"
import type { CodeReviewFixtureResources } from "../../../src/code-review/analysis/test-fixture.ts"

const resources: CodeReviewFixtureResources = { roots: [], repositories: [] }
const TARGET = "src/z-feature.ts"

afterEach(() => {
  for (const repository of resources.repositories.splice(0)) repository.close()
  for (const root of resources.roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function until(condition: () => boolean) {
  for (let attempt = 0; attempt < 1000 && !condition(); attempt++)
    await new Promise((resolve) => setTimeout(resolve, 1))
  expect(condition()).toBe(true)
}

describe("registered structural reading path", () => {
  test("pinned RPC analysis drives ranked session items, changed tokens, context and honest one-sided rows", async () => {
    const { comparison, transport, call, observed } =
      await createRegisteredReadingFixture(resources)
    const session = new ReviewSession(transport, comparison, new AbortController().signal)
    await session.load()

    const expectedOrder = [
      "src/conflict.ts",
      "src/created.ts",
      "src/deleted.ts",
      "src/new-name.ts",
      "src/old-name.ts",
      TARGET,
      "a/package.json",
      "tests/reader.test.ts",
      "docs/readme.md",
      "generated/api.generated.ts",
      "pnpm-lock.yaml",
      "assets/image.png",
    ]
    expect(session.files().map((file) => file.path)).toEqual(expectedOrder)
    expect(session.items().map((item) => item.id)).toEqual(expectedOrder)
    expect(observed.analysisPaths).toEqual([])

    session.near([expectedOrder[0]!])
    await until(() =>
      ["src/conflict.ts", "src/created.ts", "src/deleted.ts"].every((path) =>
        ["ready", "opaque", "failed"].includes(session.view(path).phase),
      ),
    )
    expect([...new Set(observed.sourcePaths)]).toEqual(expectedOrder.slice(0, 3))
    expect(new Set(observed.analysisPaths)).toEqual(
      new Set(["src/conflict.ts", "src/created.ts", "src/deleted.ts"]),
    )
    const targets: CodeViewScrollTarget[] = []
    const handle = {
      scrollTo(target: CodeViewScrollTarget) {
        targets.push(target)
      },
    } as ReviewCodeViewHandle
    const isCurrent = () => true
    await navigateReviewChange({
      session,
      handle,
      currentPath: "src/created.ts",
      selection: { path: "src/created.ts", side: "head", startLine: 1, endLine: 1 },
      direction: 1,
      isCurrent,
    })
    expect(targets.at(-1)).toMatchObject({ type: "line", id: "src/deleted.ts" })
    await navigateReviewChange({
      session,
      handle,
      currentPath: "src/new-name.ts",
      selection: { path: "src/new-name.ts", side: "head", startLine: 1, endLine: 1 },
      direction: -1,
      isCurrent,
    })
    expect(targets.at(-1)).toMatchObject({ type: "line", id: "src/deleted.ts" })

    const file = session.file(TARGET)!
    const pair = pinnedPair(comparison, file)
    const valid = await transport.analysis!(
      { comparison, file, base: pair.base, head: pair.head },
      new AbortController().signal,
    )
    expect(valid).toMatchObject({
      comparisonID: comparison.identity.comparisonID,
      path: TARGET,
      status: "ready",
      baseSource: pair.base,
      headSource: pair.head,
      diff: { engine: "difftastic", path: TARGET },
    })

    const directRename = (await call("structural", {
      sessionID: "ses-reading-experience",
      comparisonID: comparison.identity.comparisonID,
      previousPath: "src/old-name.ts",
      path: "src/new-name.ts",
    })) as CodeReviewStructuralResult
    expect(directRename).toMatchObject({
      status: "ready",
      baseSource: { path: "src/old-name.ts" },
      headSource: { path: "src/new-name.ts" },
      diff: { path: "src/new-name.ts", previousPath: "src/old-name.ts" },
    })

    const retainedTransport = {
      ...transport,
      analysis: async (request: Parameters<NonNullable<typeof transport.analysis>>[0]) =>
        request.file.path === TARGET
          ? valid
          : transport.analysis!(request, new AbortController().signal),
    }
    const retained = new ReviewSession(retainedTransport, comparison, new AbortController().signal)
    const renderedItems = new Map<string, ReviewItem>()
    retained.onItem = (item) => renderedItems.set(item.id, item)
    await retained.load()
    await retained.ensure(TARGET)
    expect(retained.view(TARGET)).toMatchObject({ phase: "ready", engine: "structural" })
    expect(retained.fallback().has(TARGET)).toBe(false)
    const diff = renderedItems.get(TARGET)!.fileDiff
    expect(Object.values(diff.intraLineRanges?.additions ?? {}).flat().length).toBeGreaterThan(0)
    expect(
      diff.hunks.some((hunk) => hunk.hunkContent.some((part) => part.type === "context")),
    ).toBe(true)

    await retained.ensure("src/created.ts")
    await retained.ensure("src/deleted.ts")
    const created = renderedItems.get("src/created.ts")!.fileDiff
    const deleted = renderedItems.get("src/deleted.ts")!.fileDiff
    expect(created.type).toBe("new")
    expect(deleted.type).toBe("deleted")
    expect(Object.values(created.intraLineRanges?.additions ?? {}).flat()).toHaveLength(0)
    expect(Object.values(deleted.intraLineRanges?.deletions ?? {}).flat()).toHaveLength(0)

    await retained.ensure("assets/image.png")
    expect(retained.view("assets/image.png")).toEqual({ phase: "opaque" })
    session.dispose()
    retained.dispose()
  })

  test("registered results with changed comparison, digest, source side/object, or diff path fall back", async () => {
    const { comparison, transport } = await createRegisteredReadingFixture(resources)
    const baseline = new ReviewSession(transport, comparison, new AbortController().signal)
    await baseline.load()
    const file = baseline.file(TARGET)!
    const pair = pinnedPair(comparison, file)
    const valid = await transport.analysis!(
      { comparison, file, base: pair.base, head: pair.head },
      new AbortController().signal,
    )
    expect(valid).toBeDefined()

    const invalid: FileAnalysis[] = [
      { ...valid!, comparisonID: "d".repeat(64) },
      { ...valid!, sourceID: "e".repeat(64) },
      {
        ...valid!,
        baseSource: { ...valid!.baseSource!, side: "head" },
      },
      {
        ...valid!,
        headSource: { ...valid!.headSource!, revision: `sha256:${"f".repeat(64)}` },
      },
      {
        ...valid!,
        diff: valid!.diff ? { ...valid!.diff, path: "src/other.ts" } : null,
      },
    ]
    for (const result of invalid)
      expect(
        await matchingStructuralAnalysis({
          comparison,
          file,
          path: TARGET,
          base: pair.base,
          head: pair.head,
          analysis: result,
        }),
      ).toBeUndefined()

    const mismatchedSession = new ReviewSession(
      { ...transport, analysis: async () => invalid[1] },
      comparison,
      new AbortController().signal,
    )
    await mismatchedSession.load()
    await mismatchedSession.ensure(TARGET)
    expect(mismatchedSession.view(TARGET)).toMatchObject({
      phase: "ready",
      engine: "line",
      degraded: "Structural result unavailable or mismatched; showing a line diff.",
    })
    expect(mismatchedSession.fallback().has(TARGET)).toBe(true)
    baseline.dispose()
    mismatchedSession.dispose()
  })

  test("a missing live base stays unavailable, ranks visibly, and never triggers source or analysis reads", async () => {
    const unavailablePath = "src/unavailable.ts"
    const { comparison, transport, observed } = await createRegisteredReadingFixture(resources, {
      unavailablePath,
    })
    const session = new ReviewSession(transport, comparison, new AbortController().signal)
    await session.load()
    expect(comparison.identity.mode).toBe("live")
    expect(
      session
        .files()
        .map((file) => file.path)
        .slice(0, 3),
    ).toEqual(["src/conflict.ts", unavailablePath, "src/created.ts"])

    session.near(["src/conflict.ts"])
    await until(() => session.view(unavailablePath).phase === "unavailable")
    expect(observed.sourcePaths).not.toContain(unavailablePath)
    expect(observed.analysisPaths).not.toContain(unavailablePath)
    session.dispose()
  })
})

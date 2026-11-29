// LZ-307 audit probe (not a product test). Run from the repository root:
//   bun run design/reviews/changes-desktop-source-audit-20261129/probes/session-races.probe.ts
// It prints observations as JSON. It asserts nothing, so a later repair changes the output
// rather than failing a suite; the brief turns each demonstrated defect into a real regression.
import { rmSync } from "node:fs"
import type { CodeReviewFixtureResources } from "../../../../src/code-review/analysis/test-fixture.ts"
import {
  ReviewSession,
  estimatedRows,
  placeholderDiff,
} from "../../../../src/code-review/ui/session.ts"
import { navigateReviewChange } from "../../../../src/code-review/ui/reading/change-navigation.ts"
import { readable } from "../../../../src/code-review/ui/model/files.ts"
import { applyReviewTarget } from "../../../../src/code-review/ui/loading/navigation.ts"
import { createRegisteredReadingFixture } from "../../../../test/code-review/reading-experience/registered-fixture.ts"

const resources: CodeReviewFixtureResources = { roots: [], repositories: [] }
const observations: Record<string, unknown> = {}

try {
  // P1. Placeholder geometry: what a one-line hunk renders before its text arrives.
  const oneLineHunk = {
    path: "x.ts",
    status: "modified",
    kind: "text",
    hunks: [{ baseStart: 303, baseEnd: 303, headStart: 303, headEnd: 303 }],
  }
  const rows = estimatedRows(oneLineHunk as never)
  const diff = placeholderDiff("x.ts", rows)
  const hunk = diff.hunks[0]!
  observations.placeholder = {
    estimatedRows: rows,
    collapsedBefore: hunk.collapsedBefore,
    firstNumberedLine: hunk.additionStart,
    lastNumberedLine: hunk.additionStart + hunk.additionCount - 1,
    everyLineIsNewlineOnly: diff.additionLines.every((line) => line === "\n"),
  }

  // P2. Explicit ensure() of an offscreen file, then a viewport report elsewhere.
  const { comparison, transport } = await createRegisteredReadingFixture(resources, {
    additionalFiles: 19,
  })
  const session = new ReviewSession(transport, comparison, new AbortController().signal)
  await session.load()
  const paths = session.files().map((file) => file.path)
  const first = paths[0]!
  const far = session
    .files()
    .filter((file) => readable(file) && file.status !== "unavailable")
    .at(-1)!.path
  const ensured = session.ensure(far)
  const phaseAfterEnsure = session.view(far).phase
  // What panel.onRendered does on the next Pierre post-render while the reader is still near the top.
  session.near([first])
  await ensured
  observations.ensureThenNear = {
    files: paths.length,
    target: far,
    phaseAfterEnsure,
    phaseAfterEnsureResolved: session.view(far).phase,
    builtItemIsPlaceholder: String(
      session.items().find((item) => item.id === far)?.fileDiff.cacheKey,
    ).startsWith("lz-review-placeholder"),
  }

  // P3. applyReviewTarget (pinned navigation) under the same race.
  const notices: string[] = []
  const navSession = new ReviewSession(transport, comparison, new AbortController().signal)
  await navSession.load()
  const navTarget = navSession
    .files()
    .filter((file) => readable(file) && file.status !== "unavailable")
    .at(-1)!.path
  const scrolls: unknown[] = []
  const applied = applyReviewTarget({
    session: navSession,
    handle: { select: () => {}, scrollTo: (target) => scrolls.push(target) },
    target: { requestID: "probe", path: navTarget, startLine: 1 },
    isCurrent: () => true,
    clearTarget: () => {},
    notify: (message) => notices.push(message),
    select: () => {},
  })
  navSession.near([navSession.files()[0]!.path])
  await applied
  observations.pinnedNavigationThenNear = { target: navTarget, scrolls, notices }
  const controlScrolls: unknown[] = []
  const controlNotices: string[] = []
  const navControl = new ReviewSession(transport, comparison, new AbortController().signal)
  await navControl.load()
  await applyReviewTarget({
    session: navControl,
    handle: { select: () => {}, scrollTo: (target) => controlScrolls.push(target) },
    target: { requestID: "probe-control", path: navTarget, startLine: 1 },
    isCurrent: () => true,
    clearTarget: () => {},
    notify: (message) => controlNotices.push(message),
    select: () => {},
  })
  observations.pinnedNavigationControl = { scrolls: controlScrolls, notices: controlNotices }
  navControl.dispose()

  // P4. Ensure a far file with nothing else racing: control for P2.
  const control = new ReviewSession(transport, comparison, new AbortController().signal)
  await control.load()
  await control.ensure(far)
  observations.ensureControl = { phase: control.view(far).phase }

  session.dispose()
  navSession.dispose()
  control.dispose()
} finally {
  for (const repository of resources.repositories.splice(0)) repository.close()
  for (const root of resources.roots.splice(0)) rmSync(root, { recursive: true, force: true })
}

// P5. Previous change inside one file, with three earlier regions in ascending order
// (pierreRegions emits ascending lines; see the audit report).
{
  const scrolled: Array<{ lineNumber?: number }> = []
  const regions = [10, 50, 90].map((line) => ({ line, endLine: line + 2, side: "additions" }))
  const fakeSession = {
    view: () => ({ phase: "ready", regions }),
    files: () => [],
    ensure: async () => {},
  }
  const fakeHandle = { scrollTo: (target: { lineNumber?: number }) => scrolled.push(target) }
  await navigateReviewChange({
    session: fakeSession as never,
    handle: fakeHandle as never,
    currentPath: "x.ts",
    selection: { path: "x.ts", side: "head", startLine: 100, endLine: 100 },
    direction: -1,
    isCurrent: () => true,
  })
  await navigateReviewChange({
    session: fakeSession as never,
    handle: fakeHandle as never,
    currentPath: "x.ts",
    selection: { path: "x.ts", side: "head", startLine: 5, endLine: 5 },
    direction: 1,
    isCurrent: () => true,
  })
  observations.previousChangeWithinFile = {
    regions: regions.map((region) => region.line),
    previousFromLine100: scrolled[0]?.lineNumber,
    nextFromLine5: scrolled[1]?.lineNumber,
  }
}

console.log(JSON.stringify(observations, null, 2))

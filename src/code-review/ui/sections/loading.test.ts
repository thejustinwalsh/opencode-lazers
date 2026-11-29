import { expect, test } from "bun:test"
import { exactSymbolForRange, loadFileSections } from "./loading.ts"
import type {
  CodeReviewComparison,
  CodeReviewSectionPage,
  CodeReviewSymbolPage,
} from "../../contract.ts"
import type { ReviewFile } from "../model/files.ts"
import type { CodeReviewRange } from "../../discussions/contract.ts"
import type { CodeReviewSourceIdentity } from "../../contract.ts"

const comparisonID = "a".repeat(64)
const comparison = {
  identity: {
    comparisonID,
    projectID: "project",
    taskID: "11111111-1111-4111-8111-111111111111",
    headRevision: "b".repeat(40),
  },
} as CodeReviewComparison
const file = {
  path: "src/new.ts",
  baseInventory: { path: "src/old.ts" },
  headInventory: { path: "src/new.ts" },
  baseSide: "base",
  headSide: "head",
} as ReviewFile
const page: CodeReviewSectionPage = {
  comparison: comparison.identity,
  sourceID: "c".repeat(64),
  sectionsID: "d".repeat(64),
  producerVersion: "symbols-v1",
  state: "ready",
  sections: [],
  nextCursor: null,
}
const source = {
  version: 1,
  projectID: "project",
  taskID: "11111111-1111-4111-8111-111111111111",
  planID: null,
  attemptID: null,
  comparisonID,
  mode: "attempt",
  side: "head",
  path: "src/new.ts",
  revision: "e".repeat(40),
} as CodeReviewSourceIdentity
const range: CodeReviewRange = {
  startLine: 1,
  startCol: 0,
  endLine: 1,
  endCol: 4,
}

test("section loading keeps the exact comparison and true renamed-side paths", async () => {
  let request: unknown
  const loaded = await loadFileSections(
    {
      sections: async (input) => {
        request = input
        return page
      },
    },
    comparison,
    file,
    new AbortController().signal,
  )

  expect(request).toEqual({
    comparisonID,
    path: "src/new.ts",
    previousPath: "src/old.ts",
    baseSide: "base",
    headSide: "head",
  })
  expect(loaded).toMatchObject({ state: "ready", sourceID: page.sourceID })
})

test("section loading rejects stale comparison and changing page identities", async () => {
  await expect(
    loadFileSections(
      {
        sections: async () =>
          ({
            ...page,
            comparison: { ...page.comparison, headRevision: "e".repeat(40) },
          }) as CodeReviewSectionPage,
      },
      comparison,
      file,
      new AbortController().signal,
    ),
  ).rejects.toThrow("selected comparison")

  let pageNumber = 0
  await expect(
    loadFileSections(
      {
        sections: async () =>
          ({
            ...page,
            sourceID: pageNumber++ === 0 ? "c".repeat(64) : "e".repeat(64),
            nextCursor: pageNumber === 1 ? "next-page" : null,
          }) as CodeReviewSectionPage,
      },
      comparison,
      file,
      new AbortController().signal,
    ),
  ).rejects.toThrow("changed identity")
})

test("section and symbol reads stop at the native index page bounds", async () => {
  let sectionCalls = 0
  await expect(
    loadFileSections(
      {
        sections: async () => ({
          ...page,
          nextCursor: `section-${++sectionCalls}`,
        }),
      },
      comparison,
      file,
      new AbortController().signal,
    ),
  ).rejects.toThrow("navigation limit")
  expect(sectionCalls).toBe(200)

  const symbolPage: CodeReviewSymbolPage = {
    source,
    producerVersion: "symbols-v1",
    indexID: "f".repeat(64),
    state: "parsed",
    symbols: [],
    nextCursor: "next",
  }
  let symbolCalls = 0
  await expect(
    exactSymbolForRange(
      {
        symbols: async () => ({
          ...symbolPage,
          nextCursor: `symbol-${++symbolCalls}`,
        }),
      },
      source,
      range,
      new AbortController().signal,
    ),
  ).rejects.toThrow("navigation limit")
  expect(symbolCalls).toBe(100)
})

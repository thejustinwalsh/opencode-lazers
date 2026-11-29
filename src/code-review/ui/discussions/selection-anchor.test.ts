import { expect, test } from "bun:test"
import type { ReviewFile } from "../model/files.ts"
import type { CodeSelection } from "../model/selection.ts"
import type { ReviewSession } from "../session.ts"
import { selectionAnchor } from "./selection-anchor.ts"

const file = {
  path: "src/current.ts",
  baseInventory: { path: "src/old.ts" },
  headInventory: { path: "src/current.ts" },
  base: { side: "base", revision: "base-object", kind: "text", size: 9 },
  head: { side: "head", revision: "head-object", kind: "text", size: 9 },
} as unknown as ReviewFile
const selection: CodeSelection = {
  path: file.path,
  side: "base",
  startLine: 2,
  endLine: 2,
  startChar: 1,
  endChar: 4,
}

function selectedSession(text: { base: string | null; head: string | null }) {
  return {
    file: () => file,
    textsOf: () => text,
    comparison: {
      identity: {
        projectID: "project",
        taskID: "11111111-1111-4111-8111-111111111111",
        comparisonID: "a".repeat(64),
        baseRevision: "base",
        headRevision: "head",
        snapshotID: null,
      },
    },
  } as unknown as ReviewSession
}

test("selection anchors retain the real side path, character range, excerpt, and identity", () => {
  const anchor = selectionAnchor(
    selectedSession({ base: "x\n  foo\nz", head: "x\nbar\nz" }),
    selection,
  )
  expect(anchor).toMatchObject({
    source: {
      comparisonID: "a".repeat(64),
      path: "src/old.ts",
      side: "base",
      revision: "base-object",
    },
    baseRevision: "base",
    headRevision: "head",
    startLine: 2,
    endLine: 2,
    startChar: 1,
    endChar: 4,
    excerpt: " fo",
    range: { startLine: 2, endLine: 2, startCol: 1, endCol: 4 },
  })
})

test("selection anchors refuse absent or unreadable source text", () => {
  expect(selectionAnchor(undefined, selection)).toBeUndefined()
  expect(
    selectionAnchor(selectedSession({ base: null, head: "present" }), selection),
  ).toBeUndefined()
})

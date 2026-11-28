import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import type { CodeReviewResolver } from "../comparisons/resolver.ts"
import { CodeReviewSourceIdentitySchema } from "../contract.ts"
import { CodeReviewThreadSchema, type CodeReviewRange } from "./contract.ts"
import { locateReviewAnchor } from "./relocation.ts"
import fixture from "../../../test/code-review/discussion-fixtures/relocation.json" with { type: "json" }

const source = CodeReviewSourceIdentitySchema.parse({
  version: 1,
  projectID: "project",
  taskID: "70cc1c08-0530-43ad-aad2-70b934243dbd",
  planID: null,
  attemptID: "724f0384-9018-49e4-8fbe-7e5e999a9db1",
  comparisonID: "a".repeat(64),
  mode: "attempt",
  side: "head",
  path: "src/example.ts",
  revision: "b".repeat(40),
})
const targetComparisonID = "c".repeat(64)
const targetComparison = {
  available: true,
  identity: {
    projectID: source.projectID,
    taskID: source.taskID,
    comparisonID: targetComparisonID,
  },
}

type ResolverFixture = {
  originalText: string
  targetText: string
  oldPath?: string
  newPath?: string
  originalObjectID?: string
  targetObjectID?: string | null
  candidates?: string[]
}

type FixtureFile = { objectID: string | null; kind: string }

function thread(range: CodeReviewRange, symbol?: Record<string, unknown>) {
  return CodeReviewThreadSchema.parse({
    id: "2a603907-c884-40ae-b2e8-99be1958a646",
    projectID: source.projectID,
    taskID: source.taskID,
    anchor: {
      id: "ae5ea2d1-2418-4ab3-b773-b5d222b5f874",
      source,
      range,
      excerpt: "const target = 42",
      ...(symbol ? { symbol } : {}),
      createdAt: 1,
    },
    state: "open",
    revision: 1,
    correctionTaskID: null,
    createdAt: 1,
    updatedAt: 1,
  })
}

function pathsFor(input: ResolverFixture) {
  const originalPath = input.oldPath ?? source.path
  const targetPath = input.newPath ?? originalPath
  return { originalPath, targetPath }
}

function currentTargetObjectID(input: ResolverFixture): string {
  return input.targetObjectID ?? "d".repeat(40)
}

function targetAtOriginalPath(input: ResolverFixture): FixtureFile {
  return input.newPath
    ? { objectID: null, kind: "absent" }
    : { objectID: currentTargetObjectID(input), kind: "text" }
}

function targetAtNewPath(input: ResolverFixture): FixtureFile {
  return {
    objectID: input.newPath
      ? (input.targetObjectID ?? source.revision)
      : currentTargetObjectID(input),
    kind: "text",
  }
}

function baseAtOriginalPath(input: ResolverFixture): FixtureFile {
  return input.newPath
    ? { objectID: source.revision, kind: "text" }
    : { objectID: null, kind: "absent" }
}

function comparisonFiles(
  input: ResolverFixture,
  originalPath: string,
  targetPath: string,
): Map<string, FixtureFile> {
  return new Map([
    [
      `${source.comparisonID}:head:${originalPath}`,
      { objectID: input.originalObjectID ?? source.revision, kind: "text" },
    ],
    [`${targetComparisonID}:head:${originalPath}`, targetAtOriginalPath(input)],
    [`${targetComparisonID}:head:${targetPath}`, targetAtNewPath(input)],
    [`${targetComparisonID}:base:${originalPath}`, baseAtOriginalPath(input)],
    [`${targetComparisonID}:base:${targetPath}`, { objectID: null, kind: "absent" }],
  ])
}

function resolver(input: ResolverFixture): CodeReviewResolver {
  const { originalPath, targetPath } = pathsFor(input)
  const targetSource = {
    ...source,
    comparisonID: targetComparisonID,
    path: targetPath,
    revision: currentTargetObjectID(input),
  }
  const files = comparisonFiles(input, originalPath, targetPath)
  const fake = {
    projectID: source.projectID,
    repository: {
      projectDirectory: "/project",
      read: <T>(run: (db: unknown) => T) =>
        run({
          query: () => ({
            all: () => (input.candidates ?? []).map((path) => ({ path })),
          }),
        }),
    },
    store: {
      comparison: () => targetComparison,
      file: (comparisonID: string, side: string, path: string) =>
        files.get(`${comparisonID}:${side}:${path}`),
    },
    sourceIdentity: (_comparison: unknown, _side: string, path: string) => ({
      ...targetSource,
      path,
    }),
    structuralSourceText: async (identity: { comparisonID: string }) =>
      identity.comparisonID === source.comparisonID ? input.originalText : input.targetText,
  }
  return fake as unknown as CodeReviewResolver
}

test("unchanged exact context follows a moved range without changing its original anchor", async () => {
  const selected = "const target = 42"
  const anchor = thread({ startLine: 2, endLine: 2, startCol: 0, endCol: selected.length })
  const result = await locateReviewAnchor(
    resolver({
      originalText: fixture.samePath.source,
      targetText: fixture.samePath.moved,
    }),
    anchor,
    targetComparisonID,
    new AbortController().signal,
  )
  expect(result).toMatchObject({
    status: "located",
    source: { path: source.path, comparisonID: targetComparisonID },
    range: { startLine: 3, endLine: 3, startCol: 0, endCol: selected.length },
  })
  expect(anchor.anchor.source).toEqual(source)
  expect(anchor.anchor.range).toEqual({
    startLine: 2,
    endLine: 2,
    startCol: 0,
    endCol: selected.length,
  })
})

test("changed and duplicate context cannot be relocated", async () => {
  const anchor = thread({
    startLine: 2,
    endLine: 2,
    startCol: 0,
    endCol: "const target = 42".length,
  })
  const changed = await locateReviewAnchor(
    resolver({ originalText: fixture.samePath.source, targetText: fixture.samePath.changed }),
    anchor,
    targetComparisonID,
    new AbortController().signal,
  )
  const duplicate = await locateReviewAnchor(
    resolver({
      originalText: fixture.samePath.source,
      targetText: fixture.samePath.ambiguous,
    }),
    anchor,
    targetComparisonID,
    new AbortController().signal,
  )
  expect(changed).toEqual({ status: "outdated" })
  expect(duplicate).toEqual({ status: "ambiguous" })
})

test("a unique pinned rename requires unchanged object identity on opposite sides", async () => {
  const pathFixture = fixture.rename
  const text = `${pathFixture.source}export const tail = true\n`
  const selected = pathFixture.source.trimEnd()
  const anchor = thread({ startLine: 1, endLine: 1, startCol: 0, endCol: selected.length })
  const renamedSource = { ...anchor.anchor.source, path: pathFixture.oldPath }
  const renamedThread = CodeReviewThreadSchema.parse({
    ...anchor,
    anchor: { ...anchor.anchor, source: renamedSource, excerpt: selected },
  })
  const result = await locateReviewAnchor(
    resolver({
      originalText: text,
      targetText: text,
      oldPath: pathFixture.oldPath,
      newPath: pathFixture.newPath,
      originalObjectID: source.revision,
      targetObjectID: source.revision,
      candidates: [pathFixture.newPath],
    }),
    renamedThread,
    targetComparisonID,
    new AbortController().signal,
  )
  expect(result).toMatchObject({
    status: "located",
    source: { path: pathFixture.newPath },
    range: { startLine: 1, startCol: 0, endCol: selected.length },
  })
})

test("symbol movement requires an exact declaration text hash", async () => {
  const symbolText = "function target() { return 42 }"
  const original = `header\n${symbolText}\nfooter\n`
  const moved = `new header\nheader\n${symbolText}\nfooter\n`
  const hash = createHash("sha256").update(symbolText).digest("hex")
  const range = { startLine: 2, endLine: 2, startCol: 0, endCol: symbolText.length }
  const anchor = thread(range, {
    id: "symbol-target",
    name: "target",
    qualifiedName: "module.target",
    kind: "function",
    startLine: 2,
    endLine: 2,
    range,
    textHash: hash,
    producerVersion: "fixture-v1",
  })
  const result = await locateReviewAnchor(
    resolver({ originalText: original, targetText: moved }),
    anchor,
    targetComparisonID,
    new AbortController().signal,
  )
  expect(result).toMatchObject({
    status: "located",
    range: { startLine: 3, endLine: 3, startCol: 0, endCol: symbolText.length },
  })
})

import { describe, expect, test } from "bun:test"
import type {
  CodeReviewComparison,
  CodeReviewSourceIdentity,
  CodeReviewStructuralResult,
} from "../../contract.ts"
import type { StructuralDiff } from "../../structural/contract.ts"
import type { ReviewFile } from "../model/files.ts"
import { checkedStructuralResult, structuralAnalysisSource } from "./structural.ts"
import { reviewFingerprint, structuralSourceReference } from "./identity.ts"

const taskID = "11111111-1111-4111-8111-111111111111"
const planID = "22222222-2222-4222-8222-222222222222"
const attemptID = "33333333-3333-4333-8333-333333333333"
const comparisonID = "a".repeat(64)
const path = "src/example.ts"
const oid = (n: number) => n.toString(16).padStart(40, "0")

const comparison = {
  identity: {
    version: 1,
    comparisonID,
    projectID: "project",
    taskID,
    planID,
    attemptID,
    mode: "attempt",
    baseRevision: oid(1),
    headRevision: oid(2),
    snapshotID: null,
    capturedAt: null,
    attribution: "committed",
  },
  sides: ["base", "head"],
} as unknown as CodeReviewComparison

const baseInventory = {
  side: "base",
  path,
  mode: "100644",
  objectID: oid(10),
  size: 12,
  kind: "text",
  status: "modified",
} as const
const headInventory = {
  ...baseInventory,
  side: "head",
  objectID: oid(11),
} as const
const file = {
  path,
  status: "modified",
  baseSide: "base",
  headSide: "head",
  baseInventory,
  headInventory,
  base: { side: "base", revision: oid(10), kind: "text", size: 12 },
  head: { side: "head", revision: oid(11), kind: "text", size: 12 },
  hunks: [],
  attributionTaskIDs: [],
} as unknown as ReviewFile

const source = (side: "base" | "head", revision: string): CodeReviewSourceIdentity => ({
  version: 1,
  projectID: "project",
  taskID,
  planID,
  attemptID,
  comparisonID,
  mode: "attempt",
  side,
  path,
  revision,
})
const baseSource = source("base", oid(10))
const headSource = source("head", oid(11))
const diff: StructuralDiff = {
  path,
  engineVersion: "0.71.0",
  status: "changed",
  language: "typescript",
  engine: "difftastic",
  alignedLines: [[1, 1]],
  hunks: [[{ base: { line: 1, tokens: [] }, head: { line: 1, tokens: [] } }]],
}

async function makeResult(
  overrides: Partial<CodeReviewStructuralResult> = {},
): Promise<CodeReviewStructuralResult> {
  const sourceID = await reviewFingerprint({
    comparison: comparison.identity,
    engineVersion: "0.71.0",
    base: structuralSourceReference(baseInventory, baseSource),
    head: structuralSourceReference(headInventory, headSource),
  })
  if (!sourceID) throw new Error("Web Crypto is required by the review adapter.")
  return {
    comparison: comparison.identity,
    sourceID,
    baseSource,
    headSource,
    status: "ready",
    diff,
    reason: null,
    ...overrides,
  }
}

const request = { comparison, file, base: baseSource, head: headSource }

describe("structural review adapter", () => {
  test("accepts the exact comparison, source objects, source digest and Difftastic diff", async () => {
    const result = await makeResult()
    expect(await checkedStructuralResult(result, request)).toMatchObject({
      comparisonID,
      sourceID: result.sourceID,
      path,
      baseSource,
      headSource,
      status: "ready",
      diff,
    })
  })

  test("rejects a wrong comparison, digest, side, object or path", async () => {
    const result = await makeResult()
    expect(
      await checkedStructuralResult(
        { ...result, comparison: { ...result.comparison, capturedAt: 1 } },
        request,
      ),
    ).toBeUndefined()
    expect(
      await checkedStructuralResult({ ...result, sourceID: "f".repeat(64) }, request),
    ).toBeUndefined()
    expect(
      await checkedStructuralResult(
        { ...result, baseSource: { ...baseSource, side: "head" } },
        request,
      ),
    ).toBeUndefined()
    expect(
      await checkedStructuralResult(
        { ...result, headSource: { ...headSource, revision: oid(12) } },
        request,
      ),
    ).toBeUndefined()
    expect(
      await checkedStructuralResult(
        { ...result, diff: { ...diff, path: "src/other.ts" } },
        request,
      ),
    ).toBeUndefined()
  })

  test("calls the existing structural operation with exact selected sides", async () => {
    const expected = await makeResult()
    let received: unknown
    const call = structuralAnalysisSource(async (input) => {
      received = input
      return expected
    })
    const analysis = await call(request, new AbortController().signal)
    expect(received).toEqual({
      comparisonID,
      path,
      baseSide: "base",
      headSide: "head",
    })
    expect(analysis?.diff).toBe(diff)
  })
})

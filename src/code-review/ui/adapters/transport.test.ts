import { describe, expect, test } from "bun:test"
import {
  CodeReview,
  type CodeReviewComparison,
  type CodeReviewReviewedBaseline,
  type CodeReviewSourceIdentity,
} from "../../contract.ts"
import type { StructuralDiff } from "../../structural/contract.ts"
import { rpcReviewTransport } from "../transport.ts"
import type { ReviewFile } from "../model/files.ts"
import { reviewFingerprint, structuralSourceReference } from "./identity.ts"

const sessionID = "11111111-1111-4111-8111-111111111111"
const taskID = "22222222-2222-4222-8222-222222222222"
const attemptID = "33333333-3333-4333-8333-333333333333"
const comparisonID = "a".repeat(64)
const path = "src/file.ts"
const comparison = {
  identity: {
    version: 1,
    comparisonID,
    projectID: "project",
    taskID,
    planID: null,
    attemptID,
    mode: "attempt",
    baseRevision: "1".repeat(40),
    headRevision: "2".repeat(40),
    snapshotID: null,
    capturedAt: null,
    attribution: "committed",
  },
  available: true,
  unavailableReason: null,
  fileCount: 1,
  changedCount: 1,
  sides: ["base", "head"],
  sourceName: "codeReview.files",
  taskReference: "LZ-1",
  taskTitle: "Review this",
  planContext: null,
} satisfies CodeReviewComparison
const baseSource: CodeReviewSourceIdentity = {
  version: 1,
  projectID: "project",
  taskID,
  planID: null,
  attemptID,
  comparisonID,
  mode: "attempt",
  side: "base",
  path,
  revision: "a".repeat(40),
}
const headSource: CodeReviewSourceIdentity = {
  ...baseSource,
  side: "head",
  revision: "b".repeat(40),
}
const baseInventory = {
  side: "base" as const,
  path,
  mode: "100644",
  objectID: baseSource.revision,
  size: 1,
  kind: "text" as const,
  status: "modified" as const,
}
const headInventory = {
  ...baseInventory,
  side: "head" as const,
  objectID: headSource.revision,
}
const file = {
  path,
  status: "modified",
  baseSide: "base",
  headSide: "head",
  baseInventory,
  headInventory,
  base: { side: "base", revision: baseSource.revision, kind: "text", size: 1 },
  head: { side: "head", revision: headSource.revision, kind: "text", size: 1 },
  hunks: [],
  attributionTaskIDs: [],
} as unknown as ReviewFile
const diff: StructuralDiff = {
  path,
  engineVersion: "0.71.0",
  status: "changed",
  language: "typescript",
  engine: "difftastic",
  alignedLines: [[1, 1]],
  hunks: [],
}

describe("native review RPC transport", () => {
  test("calls the integrated structural, reviewed-page and mark-reviewed operations", async () => {
    const calls: { method: string; input: Record<string, unknown> }[] = []
    const baseline = {
      baselineID: "c".repeat(64),
      projectID: comparison.identity.projectID,
      taskID,
      comparisonID,
      identity: comparison.identity,
      reviewedAt: 1,
    } satisfies CodeReviewReviewedBaseline
    const rpc = {
      structural: async (input: Record<string, unknown>) => {
        calls.push({ method: "structural", input })
        const sourceID = await reviewFingerprint({
          comparison: comparison.identity,
          engineVersion: "0.71.0",
          base: structuralSourceReference(baseInventory, baseSource),
          head: structuralSourceReference(headInventory, headSource),
        })
        if (!sourceID) throw new Error("Web Crypto is required")
        return {
          comparison: comparison.identity,
          sourceID,
          baseSource,
          headSource,
          status: "ready",
          diff,
          reason: null,
        }
      },
      reviewed: async (input: Record<string, unknown>) => {
        calls.push({ method: "reviewed", input })
        return { taskID, baselines: [baseline], nextCursor: null }
      },
      markReviewed: async (input: Record<string, unknown>) => {
        calls.push({ method: "markReviewed", input })
        return baseline
      },
    }
    const client = {
      rpc(contract: unknown) {
        expect(contract).toBe(CodeReview)
        return rpc
      },
    }
    const transport = rpcReviewTransport({
      client,
      sessionID,
      projectID: comparison.identity.projectID,
      projectDirectory: "/repo",
      signal: new AbortController().signal,
    })
    const signal = new AbortController().signal

    const analysis = await transport.analysis!(
      {
        comparison,
        file,
        base: baseSource,
        head: headSource,
      },
      signal,
    )
    const reviewed = await transport.reviewed(taskID, null, signal)
    const marked = await transport.markReviewed(comparison, "request-1", signal)

    expect(analysis?.diff).toBe(diff)
    expect(reviewed.baselines).toEqual([baseline])
    expect(marked).toBe(baseline)
    expect(calls.map(({ method }) => method)).toEqual(["structural", "reviewed", "markReviewed"])
    expect(calls.map(({ input }) => input.sessionID)).toEqual([sessionID, sessionID, sessionID])
    expect(calls[0]?.input).toMatchObject({
      comparisonID,
      path,
      baseSide: "base",
      headSide: "head",
    })
    expect(calls[2]?.input).toMatchObject({ comparisonID, requestID: "request-1" })
  })
})

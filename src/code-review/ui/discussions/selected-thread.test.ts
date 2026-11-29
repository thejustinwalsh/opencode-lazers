import { expect, test } from "bun:test"
import type { CodeReviewThread } from "../../discussions/contract.ts"
import type { ReviewAnchor } from "../model/anchor.ts"
import { selectedThreadForAnchor } from "./selected-thread.ts"

const source = {
  version: 1,
  projectID: "project",
  taskID: "11111111-1111-4111-8111-111111111111",
  planID: null,
  attemptID: null,
  comparisonID: "a".repeat(64),
  mode: "task",
  side: "head",
  path: "src/a.ts",
  revision: "object",
} as const
const range = { startLine: 2, endLine: 2, startCol: 1, endCol: 4 }
const thread = {
  id: "11111111-1111-4111-8111-111111111111",
  anchor: { source, range },
} as unknown as CodeReviewThread
const anchor = {
  source,
  range,
} as ReviewAnchor

test("selected thread reuse requires exact source identity and text range", async () => {
  const discussions = { getThread: async () => thread }
  await expect(
    selectedThreadForAnchor({
      discussions,
      threadID: thread.id,
      anchor,
      signal: new AbortController().signal,
    }),
  ).resolves.toBe(thread)
  await expect(
    selectedThreadForAnchor({
      discussions,
      threadID: thread.id,
      anchor: { ...anchor, range: { ...range, endCol: 5 } },
      signal: new AbortController().signal,
    }),
  ).resolves.toBeUndefined()
  await expect(
    selectedThreadForAnchor({
      discussions: {
        getThread: async () =>
          ({
            ...thread,
            anchor: { source: { ...source, revision: "changed" }, range },
          }) as CodeReviewThread,
      },
      threadID: thread.id,
      anchor,
      signal: new AbortController().signal,
    }),
  ).resolves.toBeUndefined()
})

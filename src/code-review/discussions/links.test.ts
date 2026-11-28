import { expect, test } from "bun:test"
import type { CodeReviewSourceIdentity } from "../contract.ts"
import { makeCodeReviewReference, parseCodeReviewLink } from "./links.ts"

const source: CodeReviewSourceIdentity = {
  version: 1,
  projectID: "project/with space",
  taskID: "70cc1c08-0530-43ad-aad2-70b934243dbd",
  planID: null,
  attemptID: null,
  comparisonID: "a".repeat(64),
  mode: "task",
  side: "base",
  path: "src/example.ts",
  revision: "b".repeat(40),
}

test("review links extend the issued task route and reject alternate URL shapes", () => {
  const reference = makeCodeReviewReference({
    threadID: "2a603907-c884-40ae-b2e8-99be1958a646",
    source,
    range: { startLine: 2, endLine: 2, startCol: 0, endCol: 3 },
    taskReference: "LZ-284",
  })
  expect(parseCodeReviewLink(reference.href)).toEqual({
    projectID: source.projectID,
    taskReference: "LZ-284",
    threadID: reference.threadID,
    comparisonID: source.comparisonID,
  })
  expect(parseCodeReviewLink(`https://example.invalid/${reference.href}`)).toBeUndefined()
  expect(parseCodeReviewLink(`${reference.href}&extra=1`)).toBeUndefined()
})

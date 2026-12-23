import { expect, test } from "bun:test"
import { parseTaskLink } from "./links.ts"
import { reviewOpenRequest } from "./review-links.ts"

const projectID = "project/a?x"
const projectDirectory = "/repo"
const taskID = "11111111-1111-4111-8111-111111111111"
test("canonical task review routes accept only an issued thread and exact comparison", () => {
  const threadID = "22222222-2222-4222-8222-222222222222"
  const href =
    ".lazers/tasks/70726f6a6563742f613f78/LZ-7?review=" + `${threadID}&comparison=${"a".repeat(64)}`
  expect(parseTaskLink(href)).toEqual({
    reference: "LZ-7",
    projectID,
    review: { threadID, comparisonID: "a".repeat(64) },
  })
  for (const malformed of [
    `${href}&other=1`,
    href.replace("review=", "thread="),
    href.replace(threadID, "bad"),
    href.replace(/a{64}$/, "b".repeat(63)),
  ])
    expect(parseTaskLink(malformed)).toBeUndefined()
})

test("legacy review routes preserve explicit comparison pairs and source location", () => {
  const href =
    `.lazers/review/70726f6a6563742f613f78/LZ-7?m=since&bc=${"a".repeat(64)}` +
    `&hc=${"b".repeat(64)}&c=${"b".repeat(64)}&p=src%2Fa.ts&s=base&l=4-6`
  expect(parseTaskLink(href)).toEqual({
    reference: "LZ-7",
    projectID,
    review: {
      request: {
        mode: "since",
        baseComparisonID: "a".repeat(64),
        headComparisonID: "b".repeat(64),
      },
      comparisonID: "b".repeat(64),
      path: "src/a.ts",
      side: "base",
      startLine: 4,
      endLine: 6,
    },
  })
  for (const malformed of [
    `${href}&unknown=1`,
    `${href}&m=task`,
    href.replace("p=src%2Fa.ts", "p=..%2Fsecret"),
    href.replace("l=4-6", "l=6-4"),
    href.replace("m=since", "m=unknown"),
  ])
    expect(parseTaskLink(malformed)).toBeUndefined()
})

test("review opener preserves issued pin and thread navigation", () => {
  expect(
    reviewOpenRequest({
      projectDirectory,
      taskID,
      review: {
        threadID: "22222222-2222-4222-8222-222222222222",
        comparisonID: "a".repeat(64),
        request: {
          mode: "since",
          baseComparisonID: "b".repeat(64),
          headComparisonID: "a".repeat(64),
        },
        path: "src/a.ts",
        side: "base",
        startLine: 4,
        endLine: 6,
      },
    }),
  ).toEqual({
    projectDirectory,
    taskID,
    request: { mode: "since", baseComparisonID: "b".repeat(64), headComparisonID: "a".repeat(64) },
    comparisonID: "a".repeat(64),
    threadID: "22222222-2222-4222-8222-222222222222",
    path: "src/a.ts",
    side: "base",
    startLine: 4,
    endLine: 6,
    pinned: true,
  })
})

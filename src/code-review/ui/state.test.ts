import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { sinceHeadRequest } from "./model/since-options.ts"
import { initialReviewView, navigate, reviewStores } from "./state.ts"

describe("Review navigation state", () => {
  test("keeps explicit attempt and source context while preserving reader preferences", () => {
    const existing = {
      ...initialReviewView,
      taskID: "old",
      layout: "split" as const,
      wrap: true,
      request: { mode: "since" as const, baseAttemptID: "base", headAttemptID: "head" },
    }
    const next = navigate(existing, {
      projectDirectory: "/repo",
      taskID: "task",
      request: { mode: "attempt", attemptID: "attempt" },
      path: "src/file.ts",
      side: "base",
      startLine: 4,
      endLine: 5,
      comparisonID: "a".repeat(64),
    })
    expect(next).toMatchObject({
      taskID: "task",
      request: { mode: "attempt", attemptID: "attempt" },
      target: {
        path: "src/file.ts",
        side: "base",
        startLine: 4,
        endLine: 5,
        comparisonID: "a".repeat(64),
        pinned: true,
      },
      layout: "split",
      wrap: true,
    })
  })

  test("marks imported path links pinned even when they predate comparison IDs", () => {
    const next = navigate(initialReviewView, {
      projectDirectory: "/repo",
      taskID: "task",
      pinned: true,
      request: { mode: "attempt", attemptID: "attempt" },
      path: "src/file.ts",
      startLine: 4,
    })
    expect(next.target).toMatchObject({ path: "src/file.ts", pinned: true })
  })
})

test("task navigation remains valid for the actual persisted Review store", () => {
  const projectDirectory = "/project"
  const previous = {
    ...initialReviewView,
    taskID: "prior-task",
    integrationID: "prior-integration",
    topPath: "src/prior.ts",
  }
  const next = navigate(previous, { projectDirectory, taskID: "next-task" })
  const value = { projects: { [projectDirectory]: next } }
  const encode = Schema.encodeSync(reviewStores.reviewView.schema)
  expect(() => encode(value)).not.toThrow()
  const decoded = Schema.decodeUnknownSync(reviewStores.reviewView.schema)(
    JSON.parse(JSON.stringify(encode(value))),
  )
  expect(decoded.projects[projectDirectory]?.taskID).toBe("next-task")
  expect(decoded.projects[projectDirectory]?.integrationID).toBeUndefined()
  expect(decoded.projects[projectDirectory]?.topPath).toBeUndefined()
})

test("clearing optional Review selections can round-trip through persisted settings", () => {
  const value = {
    projects: {
      "/project": {
        taskID: "task",
        request: { mode: "attempt" as const, attemptID: undefined },
        integrationID: undefined,
        discussionThreadID: undefined,
        topPath: undefined,
        target: undefined,
      },
    },
  }
  const encode = Schema.encodeSync(reviewStores.reviewView.schema)
  expect(() => encode(value)).not.toThrow()
  expect(JSON.parse(JSON.stringify(encode(value)))).toEqual({
    projects: { "/project": { taskID: "task", request: { mode: "attempt" } } },
  })
})

test("a landed Since head selection persists with cleared optional fields", () => {
  const previous = {
    mode: "since" as const,
    baseComparisonID: "reviewed-base",
    baseAttemptID: "attempt-base",
    headAttemptID: "attempt-head",
  }
  const next = sinceHeadRequest("comparison:landed-head", previous)
  const value = {
    projects: {
      "/project": {
        ...initialReviewView,
        taskID: "task",
        request: { ...next, comparisonID: undefined, attemptID: undefined },
        integrationID: undefined,
        topPath: "",
      },
    },
  }
  const encode = Schema.encodeSync(reviewStores.reviewView.schema)
  expect(() => encode(value)).not.toThrow()
  const decoded = Schema.decodeUnknownSync(reviewStores.reviewView.schema)(
    JSON.parse(JSON.stringify(encode(value))),
  )
  expect(decoded.projects["/project"]?.request).toEqual({
    mode: "since",
    baseComparisonID: "reviewed-base",
    headComparisonID: "landed-head",
  })
  expect(decoded.projects["/project"]?.integrationID).toBeUndefined()
})

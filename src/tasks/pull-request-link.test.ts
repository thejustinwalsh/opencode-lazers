import { expect, test } from "bun:test"
import { taskPullRequestLink } from "./pull-request-link.ts"

const url = "https://github.com/acme/project/pull/42"

test("task GitHub delivery presents every observed pull request state", () => {
  const cases = [
    ["MERGED", false, undefined, "Merged"],
    ["CLOSED", false, undefined, "Closed"],
    ["OPEN", true, undefined, "Draft"],
    ["OPEN", false, "checkFailed", "Checks failed"],
    ["OPEN", false, "mergeReady", "Ready to merge"],
    ["OPEN", false, undefined, "Open"],
    ["UNKNOWN", false, undefined, "Attached"],
  ] as const

  for (const [state, draft, review, status] of cases) {
    const link = taskPullRequestLink({ url, state, draft, review })
    expect(link).toMatchObject({
      number: 42,
      status,
      label: `Open PR #42 on GitHub · ${status}`,
    })
    expect(link?.detail).toBeString()
  }
})

test("task GitHub delivery rejects non-canonical links", () => {
  expect(
    taskPullRequestLink({
      url: "https://github.com/acme/project/pull/42?view=files",
      state: "OPEN",
      draft: false,
      review: undefined,
    }),
  ).toBeUndefined()
})

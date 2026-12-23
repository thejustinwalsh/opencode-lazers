import { expect, test } from "bun:test"
import { parseTaskLink, taskMarkdownLink } from "../../src/tasks/links.ts"

const projectID = "project/a?x"
test("copied Markdown uses the actual reference and a parser-recognized local path", () => {
  const markdown = taskMarkdownLink("LZ-7", projectID)
  const href = ".lazers/tasks/70726f6a6563742f613f78/LZ-7"
  expect(markdown).toBe(`[LZ-7](${href})`)
  expect(parseTaskLink(href)).toEqual({
    reference: "LZ-7",
    projectID,
  })
  for (const malformed of [
    ".lazers/tasks/70726f6a6563742f613f78/LZ-0",
    ".lazers/tasks/70726f6a6563742f613f78/LZ-07",
    ".lazers/tasks/70726f6a6563742f613f78/LZ-no",
    ".lazers/tasks/70726f6a6563742f613f78/LZ-7/extra",
    ".lazers/tasks/zz/LZ-7",
    ".lazers/tasks/ff/LZ-7",
    ".lazers/tasks/70726F6A6563742F613F78/LZ-7",
    "https://example.com/.lazers/tasks/70726f6a6563742f613f78/LZ-7",
    "lazers://task/LZ-7?project=project-a",
    "not a local task link",
  ])
    expect(parseTaskLink(malformed)).toBeUndefined()
  expect(() => taskMarkdownLink("LZ-0", projectID)).toThrow()
  expect(() => taskMarkdownLink("LZ-7", "\n")).toThrow()
})

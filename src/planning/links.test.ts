import { expect, test } from "bun:test"
import { parsePlanLink, planMarkdownLink } from "./links.ts"
const id = "0b4e2c1a-0000-4000-8000-000000000001"
test("plan links round-trip and reject malformed and unrelated paths", () => {
  const href = planMarkdownLink(id, "proj").split("(")[1]!.slice(0, -1)
  expect(parsePlanLink(href)).toEqual({ planningID: id, projectID: "proj" })
  expect(parsePlanLink(".lazers/plans/zz/x")).toBeUndefined()
  expect(parsePlanLink("src/index.ts")).toBeUndefined()
})

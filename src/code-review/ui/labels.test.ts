import { describe, expect, test } from "bun:test"
import { changesLabels } from "./labels.ts"

describe("Changes navigation labels", () => {
  test("uses Changes for the panel and explicit open wording for entry points", () => {
    expect(changesLabels).toEqual({
      panel: "Changes",
      command: "Open task changes",
      open: "Open changes",
    })
  })
})

import { expect, test } from "bun:test"
import { shippedFindingProviders } from "../../../src/code-review/findings/providers.ts"

test("the shipped findings registry publishes only implemented pinned semantic lanes", () => {
  expect(shippedFindingProviders.map(({ provider }) => provider).sort()).toEqual([
    "cccc",
    "gitleaks",
    "jscpd",
    "tree-sitter-typescript",
  ])
})

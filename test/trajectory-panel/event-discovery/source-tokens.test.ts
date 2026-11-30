import { expect, test } from "bun:test"
import { tokensOf } from "./source-tokens.ts"

test("a standalone hash in JSX text is emitted and scanning continues", () => {
  const { tokens } = tokensOf("const line = <span>PR #{pull().number}</span>;")

  expect(tokens.map((token) => token.text)).toEqual([
    "const",
    "line",
    "=",
    "<",
    "span",
    ">",
    "PR",
    "#",
    "{",
    "pull",
    "(",
    ")",
    ".",
    "number",
    "}",
    "</",
    "span",
    ">",
    ";",
  ])
})

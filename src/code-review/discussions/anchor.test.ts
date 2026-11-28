import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import type { CodeReviewSourceIdentity } from "../contract.ts"
import type { CodeReviewResolver } from "../comparisons/resolver.ts"
import { createAnchor, rangeAtOffset, rangeEvidence, selectRange } from "./anchor.ts"
import { redactReviewText } from "./privacy.ts"

const source: CodeReviewSourceIdentity = {
  version: 1,
  projectID: "project",
  taskID: "70cc1c08-0530-43ad-aad2-70b934243dbd",
  planID: null,
  attemptID: "724f0384-9018-49e4-8fbe-7e5e999a9db1",
  comparisonID: "a".repeat(64),
  mode: "attempt",
  side: "head",
  path: "src/example.ts",
  revision: "b".repeat(40),
}

test("selection and relocation coordinates count UTF-16 units across CRLF", () => {
  const window = "α😀x\r\nnext\n"
  expect(selectRange(window, { startLine: 7, endLine: 8, startCol: 1, endCol: 2 })).toBe(
    "😀x\r\nne",
  )

  const full = `prefix\n${window}suffix`
  const range = { startLine: 2, endLine: 3, startCol: 1, endCol: 2 }
  const evidence = rangeEvidence(full, range, 0)
  expect(
    full.slice(evidence.text.length ? 7 + evidence.selectionStart : 0, 7 + evidence.selectionEnd),
  ).toBe("😀x\r\nne")
  expect(rangeAtOffset(full, 8, 15)).toEqual({ startLine: 2, endLine: 3, startCol: 1, endCol: 2 })
})

test("credential redaction does not apply the trajectory display truncation limit", () => {
  const credential = "oc_sk_1234567890abcdefghijkl"
  const input = `${"x".repeat(5_000)} ${credential} trailing`
  const result = redactReviewText(input)
  expect(result.length).toBeGreaterThan(4_000)
  expect(result).not.toContain(credential)
  expect(result).toContain(" trailing")
})

test("anchors derive exact redacted excerpts from the pinned source", async () => {
  const text = "const secret = 'Bearer abcdefghijklmnop'\n"
  const resolver = {
    sourceWindow: async (input: {
      source: CodeReviewSourceIdentity
      startLine: number
      endLine: number
    }) => ({
      source: input.source,
      startLine: input.startLine,
      endLine: input.endLine,
      lineCount: 1,
      text,
    }),
  } as unknown as CodeReviewResolver
  const anchor = await createAnchor(
    resolver,
    {
      source,
      range: { startLine: 1, endLine: 1, startCol: 0, endCol: text.trimEnd().length },
    },
    "2a603907-c884-40ae-b2e8-99be1958a646",
    1,
    new AbortController().signal,
  )
  expect(anchor.excerpt).toContain("[REDACTED]")
  expect(anchor.excerpt).not.toContain("abcdefghijklmnop")
  expect(anchor.source).toEqual(source)
})

test("symbol metadata is retained only when its exact pinned declaration hash matches", async () => {
  const text = "export function answer() { return 42 }\n"
  const symbolText = text.trimEnd()
  const selection = "return 42"
  const startCol = text.indexOf(selection)
  const resolver = {
    sourceWindow: async (input: {
      source: CodeReviewSourceIdentity
      startLine: number
      endLine: number
    }) => ({
      source: input.source,
      startLine: input.startLine,
      endLine: input.endLine,
      lineCount: 1,
      text,
    }),
  } as unknown as CodeReviewResolver
  const anchor = await createAnchor(
    resolver,
    {
      source,
      range: {
        startLine: 1,
        endLine: 1,
        startCol,
        endCol: startCol + selection.length,
      },
      symbol: {
        id: "answer",
        name: "answer",
        qualifiedName: "module.answer",
        kind: "function",
        startLine: 1,
        endLine: 1,
        range: {
          startLine: 1,
          endLine: 1,
          startCol: 0,
          endCol: symbolText.length,
        },
        textHash: createHash("sha256").update(symbolText).digest("hex"),
        producerVersion: "fixture-v1",
      },
    },
    "2a603907-c884-40ae-b2e8-99be1958a646",
    1,
    new AbortController().signal,
  )
  expect(anchor.symbol?.textHash).toBe(createHash("sha256").update(symbolText).digest("hex"))
  expect(anchor.excerpt).toBe(selection)
})

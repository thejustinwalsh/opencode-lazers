import { createHash } from "node:crypto"
import { expect, test } from "bun:test"
import {
  SYSTEM_ONE_CORPUS,
  SYSTEM_ONE_CORPUS_ID,
  SYSTEM_ONE_CORPUS_REVISION,
  SYSTEM_ONE_CORPUS_SHA256,
  assertFrozenStudyCorpus,
} from "../../../src/studies/system-one/corpus.ts"

test("the public synthetic typed corpus is frozen, balanced and independently labeled", () => {
  assertFrozenStudyCorpus()
  expect(SYSTEM_ONE_CORPUS_ID).toBe("public-synthetic-system-one")
  expect(SYSTEM_ONE_CORPUS_REVISION).toBe(1)
  expect(SYSTEM_ONE_CORPUS).toHaveLength(15)
  expect(SYSTEM_ONE_CORPUS.every((testCase) => Object.isFrozen(testCase))).toBe(true)
  expect(SYSTEM_ONE_CORPUS.every((testCase) => Object.isFrozen(testCase.question))).toBe(true)
  expect(
    SYSTEM_ONE_CORPUS.every(
      (testCase) =>
        testCase.oracle.useful.includes(testCase.oracle.expected) &&
        testCase.oracle.rationale.length > 0,
    ),
  ).toBe(true)
  expect(createHash("sha256").update(JSON.stringify(SYSTEM_ONE_CORPUS)).digest("hex")).toBe(
    SYSTEM_ONE_CORPUS_SHA256,
  )
  // Pinned to the revision recorded in design/reviews/studies/system-one/results.json.
  expect(SYSTEM_ONE_CORPUS_SHA256).toBe(
    "b3395a4e6c327ad035b5030cd8571d4ef2c0131fa0e713e72c236224bef180a4",
  )
})

test("the corpus contains binary, choice and ordinal score questions", () => {
  expect(SYSTEM_ONE_CORPUS.map((testCase) => testCase.kind)).toEqual([
    "binary",
    "binary",
    "binary",
    "binary",
    "binary",
    "binary",
    "choice",
    "choice",
    "choice",
    "choice",
    "choice",
    "score",
    "score",
    "score",
    "score",
  ])
  expect(
    SYSTEM_ONE_CORPUS.every(
      (testCase) =>
        testCase.question.type ===
        {
          binary: "noul",
          choice: "choice",
          score: "score",
        }[testCase.kind],
    ),
  ).toBe(true)
})

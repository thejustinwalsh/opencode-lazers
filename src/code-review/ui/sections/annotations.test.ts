import { expect, test } from "bun:test"
import { sectionAnnotations, sectionAnnotationLabel } from "./annotations.ts"
import type { CodeReviewSection } from "../../contract.ts"

const range = (startLine: number, endLine: number) => ({
  startLine,
  startCol: 0,
  endLine,
  endCol: 4,
})

test("section annotations keep each side's path and exact source range", () => {
  const sections: CodeReviewSection[] = [
    {
      kind: "symbol",
      id: "a".repeat(64),
      name: "render",
      symbolKind: "function",
      change: "moved",
      identity: "b".repeat(64),
      basePath: "src/old.ts",
      headPath: "src/new.ts",
      baseRange: range(8, 12),
      headRange: range(3, 7),
      baseSymbol: null,
      headSymbol: null,
      identical: false,
      additions: 5,
      deletions: 5,
    },
    {
      kind: "outside",
      id: "c".repeat(64),
      basePath: "src/old.ts",
      headPath: "src/new.ts",
      baseRange: range(20, 21),
      headRange: range(16, 18),
      additions: 3,
      deletions: 2,
    },
  ]
  const file = { path: "src/new.ts", basePath: "src/old.ts", headPath: "src/new.ts" }
  const annotations = sectionAnnotations(sections, file)
  expect(annotations).toHaveLength(4)
  expect(
    annotations.map(({ side, lineNumber, metadata }) => [side, lineNumber, metadata.sourcePath]),
  ).toEqual([
    ["additions", 3, "src/new.ts"],
    ["deletions", 8, "src/old.ts"],
    ["additions", 16, "src/new.ts"],
    ["deletions", 20, "src/old.ts"],
  ])
  expect(annotations[0]?.metadata.range).toEqual(range(3, 7))
  expect(annotations[0]?.metadata.baseRange).toEqual(range(8, 12))
  expect(annotations[0]?.metadata.headRange).toEqual(range(3, 7))
  expect(sectionAnnotationLabel(annotations[0]!.metadata)).toContain("src/new.ts:3–7")

  const crossFile = sectionAnnotations(sections, { ...file, basePath: "src/unrelated.ts" })
  expect(crossFile.map(({ side }) => side)).toEqual(["additions", "additions"])
  expect(crossFile[0]?.metadata.basePath).toBe("src/old.ts") // still available as the Before link
})

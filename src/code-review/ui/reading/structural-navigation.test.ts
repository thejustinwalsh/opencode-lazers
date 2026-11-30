import { describe, expect, test } from "bun:test"
import type { CodeViewScrollTarget } from "@pierre/diffs"
import type { StructuralDiff } from "../../structural/contract.ts"
import type { CodeSelection } from "../model/selection.ts"
import { pierreRegions, toPierreDiff } from "../renderer/structural.ts"
import type { ReviewSession } from "../session.ts"
import { navigateReviewChange } from "./change-navigation.ts"

// Base and head coordinates diverge: three lines are inserted at the top, base 5-6 are deleted,
// one line is inserted after the deletion and one at the end of the file.
const base = Array.from({ length: 10 }, (_, i) => `l${i + 1}`)
const head = ["N1", "N2", "N3", "l1", "l2", "l3", "l4", "l7", "X", "l8", "l9", "l10", "E"]
const structural: StructuralDiff = {
  path: "a.ts",
  engineVersion: "0.71.0",
  status: "changed",
  language: "typescript",
  engine: "difftastic",
  alignedLines: [
    [null, 1],
    [null, 2],
    [null, 3],
    [1, 4],
    [2, 5],
    [3, 6],
    [4, 7],
    [5, null],
    [6, null],
    [7, 8],
    [null, 9],
    [8, 10],
    [9, 11],
    [10, 12],
    [null, 13],
  ],
  hunks: [
    [1, 2, 3].map((line) => ({ head: { line, tokens: [] } })),
    [5, 6].map((line) => ({ base: { line, tokens: [] } })),
    [{ head: { line: 9, tokens: [] } }],
    [{ head: { line: 13, tokens: [] } }],
  ],
}
const texts = { base: `${base.join("\n")}\n`, head: `${head.join("\n")}\n` }
const regions = pierreRegions(toPierreDiff(structural, texts))

async function step(selection: CodeSelection, direction: 1 | -1) {
  const scrolled: CodeViewScrollTarget[] = []
  const result = await navigateReviewChange({
    session: {
      files: () => [{ path: "a.ts" }],
      view: () => ({
        phase: "ready",
        engine: "structural",
        added: 5,
        removed: 2,
        sectionState: "ready",
        regions,
      }),
    } as unknown as ReviewSession,
    handle: { scrollTo: (target: CodeViewScrollTarget) => scrolled.push(target) } as never,
    currentPath: "a.ts",
    selection,
    direction,
    isCurrent: () => true,
  })
  const target = scrolled.at(-1) as { lineNumber: number; side: string } | undefined
  // The source row the view is asked to show, read from the side it names.
  const text = target && (target.side === "deletions" ? base : head)[target.lineNumber - 1]
  return { selection: result.selection, target, text }
}

const at = (side: "base" | "head", line: number): CodeSelection => ({
  path: "a.ts",
  side,
  startLine: line,
  endLine: line,
})

describe("structural-engine regions drive navigation in file order", () => {
  test("the producer orders regions by the engine's alignment and records peers", () => {
    expect(regions).toEqual([
      { side: "additions", line: 1, endLine: 3, peer: 1 },
      { side: "deletions", line: 5, endLine: 6, peer: 8 },
      { side: "additions", line: 9, endLine: 9, peer: 8 },
      { side: "additions", line: 13, endLine: 13, peer: 11 },
    ])
  })

  test("Next from head context before a pure deletion stops at the deletion", async () => {
    const next = await step(at("head", 7), 1)
    expect(next.selection).toEqual({ path: "a.ts", side: "base", startLine: 5, endLine: 6 })
    expect(next.target).toMatchObject({ side: "deletions", lineNumber: 5 })
    expect(next.text).toBe("l5")
  })

  test("Previous from head context after a pure deletion stops at the deletion", async () => {
    expect((await step(at("head", 8), -1)).text).toBe("l5")
  })

  test("Next from head context past the deletion reaches the following insertion", async () => {
    expect((await step(at("head", 8), 1)).text).toBe("X")
  })

  test("a pure insertion is reached from a base reading row", async () => {
    const next = await step(at("base", 7), 1)
    expect(next.selection).toEqual({ path: "a.ts", side: "head", startLine: 9, endLine: 9 })
    expect(next.text).toBe("X")
    expect((await step(at("base", 8), -1)).text).toBe("X")
  })

  test("beginning- and end-of-file insertions are reached from either side", async () => {
    expect((await step(at("base", 1), -1)).text).toBe("N1")
    expect((await step(at("head", 12), 1)).text).toBe("E")
    expect((await step(at("base", 10), 1)).text).toBe("E")
  })

  test("stepping from a selected region follows file order across sides", async () => {
    const fromTop = await step({ path: "a.ts", side: "head", startLine: 1, endLine: 3 }, 1)
    expect(fromTop.text).toBe("l5")
    const fromDeletion = await step({ path: "a.ts", side: "base", startLine: 5, endLine: 6 }, 1)
    expect(fromDeletion.text).toBe("X")
    const back = await step({ path: "a.ts", side: "head", startLine: 9, endLine: 9 }, -1)
    expect(back.text).toBe("l5")
  })
})

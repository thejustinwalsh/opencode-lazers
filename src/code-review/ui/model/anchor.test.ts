import { describe, expect, test } from "bun:test"
import { composerParts } from "./anchor.ts"
import type { ReviewAnchor } from "./anchor.ts"
import { encodeProjectID } from "../../../tasks/links.ts"

const CMP = "b".repeat(64)
const REF = "PX-12"
const PROJECT = "/Users/me/Projects/café"

describe("composerParts", () => {
  const anchor: ReviewAnchor = {
    source: {
      version: 1,
      projectID: PROJECT,
      taskID: "11111111-1111-4111-8111-111111111111",
      planID: null,
      attemptID: null,
      comparisonID: CMP,
      mode: "task",
      side: "base",
      path: "src/a.ts",
      revision: "c".repeat(40),
    },
    baseRevision: "d".repeat(40),
    headRevision: "e".repeat(40),
    snapshotID: null,
    startLine: 4,
    endLine: 6,
    excerpt: "const a = 1\n  return a\n}",
    createdAt: 0,
  }
  const input = {
    anchor,
    intent: "ask" as const,
    reference: REF,
    title: "Some title",
    origin: "lazers-review",
    href: `.lazers/tasks/${encodeProjectID(PROJECT)}/PX-12?review=22222222-2222-4222-8222-222222222222&comparison=${CMP}`,
    id: "note-1",
  }

  test("quote text equals excerpt exactly", () => {
    expect(composerParts(input).quote.text).toBe(anchor.excerpt)
  })

  test("note subject pins comparison, side, path, revision and span", () => {
    const { note } = composerParts(input)
    expect(note.subject).toContain(CMP)
    expect(note.subject).toContain("base side of src/a.ts")
    expect(note.subject).toContain("c".repeat(40))
    expect(note.subject).toContain("lines 4–6")
    expect(note.subject).toContain(REF)
    expect(note.href).toBe(input.href)
  })

  test("ids derive from given id", () => {
    const { quote, note } = composerParts(input)
    expect(quote.commentID).toBe("note-1:quote")
    expect(note.commentID).toBe("note-1:note")
  })

  test("single line span", () => {
    const parts = composerParts({ ...input, anchor: { ...anchor, endLine: 4 } })
    expect(parts.note.subject).toContain("line 4")
    expect(parts.note.subject).not.toContain("lines 4")
  })

  test("fix and ask differ", () => {
    const ask = composerParts(input).note
    const fix = composerParts({ ...input, intent: "fix" }).note
    expect(ask.subtitle).not.toBe(fix.subtitle)
    expect(ask.icon).not.toBe(fix.icon)
    expect(ask.subject).not.toBe(fix.subject)
  })
})

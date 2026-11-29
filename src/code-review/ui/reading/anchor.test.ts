import { describe, expect, test } from "bun:test"
import type { CodeViewLineSelection, CodeViewScrollTarget } from "@pierre/diffs"
import type { ReadingViewport } from "./anchor.ts"
import { captureReadingAnchor, restoreReadingAnchor } from "./anchor.ts"

function viewport(): ReadingViewport & {
  positions: Map<string, number>
  items: string[]
  top: number
  picked: CodeViewLineSelection | null
  targets: CodeViewScrollTarget[]
} {
  const view = {
    positions: new Map<string, number>(),
    items: [] as string[],
    top: 0,
    picked: null as CodeViewLineSelection | null,
    targets: [] as CodeViewScrollTarget[],
    renderedIDs() {
      return this.items
    },
    topOf(id: string) {
      return this.positions.get(id)
    },
    scrollTop() {
      return this.top
    },
    selection() {
      return this.picked
    },
    scrollTo(target: CodeViewScrollTarget) {
      this.targets.push(target)
    },
    select(selection: CodeViewLineSelection | null) {
      this.picked = selection
    },
  }
  return view
}

describe("reading anchor", () => {
  test("keeps the same file, pixel offset, and source range across reordered items", () => {
    const view = viewport()
    view.items = ["a.ts", "z.ts"]
    view.positions.set("a.ts", 0)
    view.positions.set("z.ts", 300)
    view.top = 326
    view.picked = { id: "z.ts", range: { start: 8, end: 9, side: "deletions" } }
    const anchor = captureReadingAnchor(view)

    view.items = ["z.ts", "a.ts"]
    view.positions.set("z.ts", 500)
    restoreReadingAnchor(view, anchor, new Set(view.items))

    expect(view.picked).toEqual({
      id: "z.ts",
      range: { start: 8, end: 9, side: "deletions" },
    })
    expect(view.targets.at(-1)).toEqual({ type: "position", position: 526 })
  })

  test("does not reapply a selection to a different file if its identity left the sequence", () => {
    const view = viewport()
    view.items = ["a.ts"]
    view.picked = { id: "removed.ts", range: { start: 1, end: 1, side: "additions" } }
    const anchor = captureReadingAnchor(view)
    view.items = ["a.ts", "other.ts"]
    view.positions.set("a.ts", 0)
    restoreReadingAnchor(view, anchor, new Set(view.items))

    expect(view.picked).toBeNull()
    expect(view.targets.at(-1)).toEqual({ type: "position", position: 0 })
  })
})

import { expect, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import type { CodeViewScrollTarget } from "@pierre/diffs"
import type { CodeReviewComparison, CodeReviewSide } from "../../contract.ts"
import type { FileRow } from "../model/files.ts"
import type { CodeSelection } from "../model/selection.ts"
import type { ReviewCodeViewHandle } from "../renderer/code-view.tsx"
import { ReviewSession } from "../session.ts"
import type { ReviewTransport } from "../transport.ts"
import { createNavigationArbiter } from "../loading/navigation-arbiter.ts"
import { createChangeSteps } from "./change-steps.ts"

const oid = (n: number) => n.toString(16).padStart(40, "0")
const comparison = {
  sides: ["base", "head"],
  identity: {
    version: 1,
    comparisonID: "c".repeat(64),
    projectID: "p",
    taskID: "11111111-1111-4111-8111-111111111111",
    planID: null,
    attemptID: null,
    mode: "task",
    baseRevision: oid(1),
    headRevision: oid(2),
    snapshotID: null,
    capturedAt: null,
    attribution: "committed",
  },
} as unknown as CodeReviewComparison

const lines = (count: number, label: string) =>
  Array.from({ length: count }, (_, i) => `${label} ${i + 1}`)
const joined = (rows: string[]) => `${rows.join("\n")}\n`

// a.ts: head inserts single lines at head 10, 50 and 90; b.ts: base 20-25 deleted.
const aBase = lines(100, "a")
const aHead = [...aBase]
for (const at of [10, 50, 90]) aHead.splice(at - 1, 0, `added ${at}`)
const bBase = lines(40, "b")
const bHead = bBase.filter((_, i) => i + 1 < 20 || i + 1 > 25)
const TEXT: Record<string, Partial<Record<CodeReviewSide, string>>> = {
  "a.ts": { base: joined(aBase), head: joined(aHead) },
  "b.ts": { base: joined(bBase), head: joined(bHead) },
}

function transport(gate: { b?: Promise<void> }): ReviewTransport {
  const row = (path: string, side: CodeReviewSide, comparisonID: string): FileRow =>
    ({
      path,
      side,
      object_id: oid(path === "a.ts" ? (side === "base" ? 10 : 11) : side === "base" ? 20 : 21),
      kind: "text",
      status: "modified",
      changed: true,
      hunks: [],
      attribution_task_ids: [],
      size: TEXT[path]![side]!.length,
      mode: "100644",
      comparison_id: comparisonID,
    }) as FileRow
  return {
    resolve: async () => comparison,
    history: async () => ({ taskID: "", revisions: [], nextCursor: null }) as never,
    task: async () => undefined,
    reviewed: async () => ({ taskID: "", baselines: [], nextCursor: null }),
    markReviewed: async () => ({}) as never,
    fileAt: async (request) => ({
      status: "present",
      row: row(request.path, request.side, request.comparisonID),
    }),
    async files(request, onPage) {
      onPage(["a.ts", "b.ts"].map((path) => row(path, request.side, request.comparisonID)))
    },
    async shape(source, signal) {
      if (source.path === "b.ts" && gate.b) await gate.b
      signal.throwIfAborted()
      const text = TEXT[source.path]![source.side as CodeReviewSide]!
      return { source, exists: true, kind: "text", lineCount: text.split("\n").length - 1 } as never
    },
    async source(source, startLine, endLine) {
      const all = TEXT[source.path]![source.side as CodeReviewSide]!.split(/(?<=\n)/)
      return {
        source,
        startLine,
        endLine,
        lineCount: all.length,
        text: all.slice(startLine - 1, endLine).join(""),
      } as never
    },
  }
}

/** Wires the steps exactly as ReviewPanel does: discussion selection and Details are separate. */
async function panel(gate: { b?: Promise<void> } = {}) {
  return createRoot(async (dispose) => {
    const session = new ReviewSession(transport(gate), comparison, new AbortController().signal)
    await session.load()
    const scrolls: CodeViewScrollTarget[] = []
    const handle = {
      scrollTo: (target: CodeViewScrollTarget) => scrolls.push(target),
      select: () => {
        throw new Error("Previous/Next must not change the highlighted selection")
      },
      // The reading row the reader left at the top: a.ts head line 100.
      visibleLine: () => ({ itemID: "a.ts", line: 100, side: "additions" as const, offset: 0 }),
    } as unknown as ReviewCodeViewHandle
    const [selection, setSelection] = createSignal<CodeSelection>()
    let detailsOpened = 0
    const arbiter = createNavigationArbiter()
    let steps!: ReturnType<typeof createChangeSteps>
    // The panel's select(): an explicit gutter/text selection that resets traversal.
    const select = (next: CodeSelection | undefined) => {
      steps.reset()
      setSelection(next)
      if (next) detailsOpened++
    }
    steps = createChangeSteps({
      session: () => session,
      handle: () => handle,
      selection,
      topPath: () => "a.ts",
      begin: () => arbiter.next(),
    })
    const lineTargets = () =>
      scrolls.flatMap((target) =>
        target.type === "line" ? [`${target.id}:${target.side}:${target.lineNumber}`] : [],
      )
    return { session, steps, selection, select, lineTargets, dispose, opened: () => detailsOpened }
  })
}

test("Previous/Next keep the reached region out of the discussion selection", async () => {
  const p = await panel()
  try {
    expect(p.session.files().map((file) => file.path)).toEqual(["a.ts", "b.ts"])
    for (const direction of [-1, -1, -1, -1] as const) await p.steps.step(direction)
    expect(p.lineTargets()).toEqual(["a.ts:additions:90", "a.ts:additions:50", "a.ts:additions:10"])
    for (const direction of [1, 1, 1] as const) await p.steps.step(direction)
    // Forward reverses through the file and crosses to the pure deletion in the next file.
    expect(p.lineTargets().slice(3)).toEqual([
      "a.ts:additions:50",
      "a.ts:additions:90",
      "b.ts:deletions:20",
    ])
    await p.steps.step(-1)
    expect(p.lineTargets().at(-1)).toBe("a.ts:additions:90")
    expect(p.selection()).toBeUndefined()
    expect(p.opened()).toBe(0)
  } finally {
    p.session.dispose()
    p.dispose()
  }
})

test("an explicit selection is the origin and supersedes a pending target", async () => {
  let release!: () => void
  const gate = { b: new Promise<void>((resolve) => (release = resolve)) }
  const p = await panel(gate)
  try {
    // From the reading row (head 100) Next waits on b.ts; the reader then selects lines and wins.
    const pending = p.steps.step(1)
    const chosen = { path: "a.ts", side: "head" as const, startLine: 55, endLine: 55 }
    p.select(chosen)
    release()
    await pending
    expect(p.lineTargets()).toEqual([])
    await p.steps.step(-1)
    expect(p.lineTargets()).toEqual(["a.ts:additions:50"])
    expect(p.selection()).toBe(chosen)
    expect(p.opened()).toBe(1)
  } finally {
    p.session.dispose()
    p.dispose()
  }
})

test("repeated steps advance from an unchanged explicit selection without rewriting it", async () => {
  const p = await panel()
  try {
    const highlighted = { path: "a.ts", side: "head" as const, startLine: 100, endLine: 100 }
    p.select(highlighted)
    for (const direction of [-1, -1, -1, -1] as const) await p.steps.step(direction)
    expect(p.lineTargets()).toEqual(["a.ts:additions:90", "a.ts:additions:50", "a.ts:additions:10"])
    for (const direction of [1, 1, 1] as const) await p.steps.step(direction)
    expect(p.lineTargets().slice(3)).toEqual([
      "a.ts:additions:50",
      "a.ts:additions:90",
      "b.ts:deletions:20",
    ])
    expect(p.selection()).toBe(highlighted)
    expect(p.opened()).toBe(1)
  } finally {
    p.session.dispose()
    p.dispose()
  }
})

test("a new explicit selection supersedes the reached region and a pending target", async () => {
  let release!: () => void
  const gate = { b: new Promise<void>((resolve) => (release = resolve)) }
  const p = await panel(gate)
  try {
    p.select({ path: "a.ts", side: "head" as const, startLine: 5, endLine: 5 })
    await p.steps.step(1)
    await p.steps.step(1)
    expect(p.lineTargets()).toEqual(["a.ts:additions:10", "a.ts:additions:50"])
    // Selection B replaces A: the next step starts from B, not from the reached head 50.
    const second = { path: "a.ts", side: "head" as const, startLine: 95, endLine: 95 }
    p.select(second)
    await p.steps.step(-1)
    expect(p.lineTargets().at(-1)).toBe("a.ts:additions:90")
    // A cross-file Next waits on b.ts; selection C arrives first and wins.
    const pending = p.steps.step(1)
    await Promise.resolve()
    const third = { path: "a.ts", side: "head" as const, startLine: 30, endLine: 30 }
    p.select(third)
    release()
    await pending
    expect(p.lineTargets()).toEqual(["a.ts:additions:10", "a.ts:additions:50", "a.ts:additions:90"])
    await p.steps.step(1)
    expect(p.lineTargets().at(-1)).toBe("a.ts:additions:50")
    expect(p.selection()).toBe(third)
    expect(p.opened()).toBe(3)
  } finally {
    p.session.dispose()
    p.dispose()
  }
})

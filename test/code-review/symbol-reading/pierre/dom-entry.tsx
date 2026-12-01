import { createMemo, createSignal } from "solid-js"
import { render } from "solid-js/web"
import {
  ReviewCodeView,
  type ReviewCodeViewHandle,
} from "../../../../src/code-review/ui/renderer/code-view.tsx"
import { sectionItems } from "../../../../src/code-review/ui/renderer/section-items.ts"
import { toPierreDiff } from "../../../../src/code-review/ui/renderer/structural.ts"
import { registerHostSyntaxTheme } from "../../../../src/code-review/ui/renderer/theme.ts"
import type { CodeReviewSection } from "../../../../src/code-review/contract.ts"
import type { StructuralDiff } from "../../../../src/code-review/structural/contract.ts"
import type { ReviewFinding } from "../../../../src/code-review/findings/contract.ts"
import { findingAnnotations } from "../../../../src/code-review/ui/findings/annotations.ts"

const path = "src/a.ts"
const base = ["// intro", "", "const existing = 1", "", "const body = 1", "", "// before"].join(
  "\n",
)
const head = ["// intro", "", "const relocated = 10", "", "const body = 2", "", "// after"].join(
  "\n",
)
const alignment: StructuralDiff = {
  path,
  engine: "difftastic",
  engineVersion: "0.71.0",
  language: "TypeScript",
  status: "changed",
  alignedLines: Array.from({ length: 7 }, (_, i) => [i + 1, i + 1]),
  hunks: [3, 5, 7].map((line) => [{ base: { line, tokens: [] }, head: { line, tokens: [] } }]),
}
const line = (n: number) => ({ startLine: n, endLine: n, startCol: 0, endCol: 10 })
const facts: CodeReviewSection[] = [
  {
    kind: "symbol",
    id: "move",
    name: "relocated",
    symbolKind: "const",
    identity: "move",
    change: "moved",
    identical: true,
    basePath: "src/old.ts",
    headPath: path,
    baseRange: line(21),
    headRange: line(3),
    baseSymbol: null,
    headSymbol: null,
    additions: 1,
    deletions: 1,
  },
  {
    kind: "symbol",
    id: "body",
    name: "body",
    symbolKind: "const",
    identity: "body",
    change: "body",
    identical: false,
    basePath: path,
    headPath: path,
    baseRange: { ...line(5), startLine: 4 },
    headRange: line(5),
    baseSymbol: null,
    headSymbol: null,
    additions: 1,
    deletions: 1,
  },
  {
    kind: "outside",
    id: "outside",
    basePath: path,
    headPath: path,
    baseRange: line(7),
    headRange: line(7),
    additions: 1,
    deletions: 1,
  },
]
const fileDiff = toPierreDiff(alignment, { base, head })
const [source, setSource] = createSignal("pin-a")
const [split, setSplit] = createSignal(false)
const [wrap, setWrap] = createSignal(false)
const read = new Set<string>()
let handle: ReviewCodeViewHandle | undefined
let selected: { path: string; side: string; line: number } | undefined
let selectionEvents = 0
const items = createMemo(() => [
  {
    id: path,
    type: "diff" as const,
    fileDiff,
    version: 1,
    slices: sectionItems(alignment, fileDiff, {
      state: "ready",
      sourceID: source(),
      sectionsID: source(),
      sections: facts,
    }),
  },
])
const root = document.createElement("div")
document.body.append(root)
registerHostSyntaxTheme()
const dispose = render(
  () => (
    <ReviewCodeView
      items={items()}
      headerKey={source()}
      mode="dark"
      mono="monospace"
      split={split()}
      wrap={wrap()}
      pool={undefined}
      fallback={new Set()}
      header={(id) => <span>{id}</span>}
      label="Test sections"
      onSelection={() => selectionEvents++}
      onRendered={() => {}}
      sectionRead={(pin) => read.has(pin)}
      onSectionRead={(pin, marked) => {
        if (marked) read.add(pin)
        else read.delete(pin)
      }}
      onSectionSelect={(section) => {
        selected = {
          path: section.sourcePath,
          side: section.side,
          line: section.range.startLine,
        }
      }}
      ref={(current) => {
        handle = current
      }}
    />
  ),
  root,
)
const button = (text: string) =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].find(
    (candidate) => candidate.textContent === text,
  )
const section = (text: string) => button(text)?.parentElement
const findRow = (number: number, text: string) => {
  for (const element of root.querySelectorAll("*"))
    for (const row of element.shadowRoot?.querySelectorAll(`[data-line="${number}"]`) ?? [])
      if (row.textContent?.includes(text)) return row
}
const hasRow = (number: number, text: string) => Boolean(findRow(number, text))
Object.assign(window, {
  __sectionFixture: {
    dispose,
    state: () => ({
      move: button("moved · relocated")?.getAttribute("aria-expanded"),
      body: button("body · body")?.getAttribute("aria-expanded"),
      outside: button("Outside declarations")?.getAttribute("aria-expanded"),
      mark: section("body · body")?.querySelector("[aria-pressed]")?.getAttribute("aria-pressed"),
      movedLine: hasRow(3, "const relocated"),
      changedLine: hasRow(5, "const body = 2"),
      outsideLine: hasRow(7, "// after"),
      baseContextSide: findRow(4, "")?.getAttribute("data-line-type"),
      selected,
      selection: handle?.selection(),
      navigationPending: handle?.navigationPending(),
      finding: Boolean(button("cccc · test-rule")),
      selectionEvents,
    }),
    toggle: (text: string) => button(text)?.click(),
    before: () =>
      [...(section("moved · relocated")?.querySelectorAll("button") ?? [])]
        .find((entry) => entry.textContent === "Before")
        ?.click(),
    markBody: () =>
      section("body · body")?.querySelector<HTMLButtonElement>("[aria-pressed]")?.click(),
    changePin: () => setSource("pin-b"),
    selectMoved: () => handle?.select({ id: path, range: { start: 3, end: 3, side: "additions" } }),
    showFullFile: () => {
      selectionEvents = 0
      button("Show full file")?.click()
    },
    showSections: () => button("Show sections")?.click(),
    arriveFinding: () => {
      const finding = {
        provider: "cccc",
        rule: "test-rule",
        summary: "A finding arrived",
        location: { source: { side: "head" }, range: line(5) },
      } as ReviewFinding
      handle?.updateItem({ ...items()[0]!, version: 2, annotations: findingAnnotations([finding]) })
    },
    layout: () => {
      setSplit(true)
      setWrap(true)
    },
  },
})

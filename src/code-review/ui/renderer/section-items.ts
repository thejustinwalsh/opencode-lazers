import type { FileDiffMetadata, IntraLineRange, StructuralRow } from "@pierre/diffs"
import { createStructuralDiff } from "@pierre/diffs"
import type { CodeReviewSection } from "../../contract.ts"
import type { StructuralDiff } from "../../structural/contract.ts"
import type { LoadedSections } from "../sections/loading.ts"
import type { SectionRange } from "../sections/annotations.ts"

export type SectionItem = {
  id: string
  pin: string
  section: CodeReviewSection
  fileDiff: FileDiffMetadata
  base?: LineSpan
  head?: LineSpan
}

type LineSpan = { start: number; end: number }

function span(range: SectionRange | null, matches: boolean, length: number) {
  if (!range || !matches) return undefined
  const start = range.startLine
  const end = range.endLine - Number(range.endLine > start && range.endCol === 0)
  return start <= end && end <= length ? { start, end } : undefined
}

function local(line: number | null, bounds: LineSpan | undefined) {
  return line !== null && bounds && line >= bounds.start && line <= bounds.end
    ? line - bounds.start
    : null
}

function crop(lines: string[], bounds: LineSpan | undefined) {
  // Pierre's lines already contain their original terminators.
  return bounds ? lines.slice(bounds.start - 1, bounds.end).join("") : ""
}

function cropSide(
  bounds: LineSpan | undefined,
  changed: ReadonlySet<number>,
  tokens: NonNullable<NonNullable<FileDiffMetadata["intraLineRanges"]>["additions"]>,
) {
  const lines: number[] = []
  const ranges: Record<number, readonly IntraLineRange[]> = {}
  if (bounds)
    for (let n = bounds.start; n <= bounds.end; n++) {
      if (changed.has(n)) lines.push(n - bounds.start)
      const marks = tokens[n - 1]
      if (marks) ranges[n - bounds.start] = marks
    }
  return { lines, ranges }
}

function contextHunk(lines: number): FileDiffMetadata["hunks"][number] {
  return {
    collapsedBefore: 0,
    additionStart: 1,
    additionCount: lines,
    additionLines: 0,
    additionLineIndex: 0,
    deletionStart: 1,
    deletionCount: lines,
    deletionLines: 0,
    deletionLineIndex: 0,
    hunkContent: [{ type: "context", lines, additionLineIndex: 0, deletionLineIndex: 0 }],
    splitLineStart: 0,
    splitLineCount: lines,
    unifiedLineStart: 0,
    unifiedLineCount: lines,
    noEOFCRAdditions: false,
    noEOFCRDeletions: false,
  }
}

function cropRows(
  aligned: StructuralDiff["alignedLines"],
  positions: [Map<number, number>, Map<number, number>],
  base: LineSpan | undefined,
  head: LineSpan | undefined,
) {
  const intervals = [base, head]
    .flatMap((bounds, side) => {
      if (!bounds) return []
      const start = positions[side]!.get(bounds.start)
      const end = positions[side]!.get(bounds.end)
      return start !== undefined && end !== undefined ? [{ start, end }] : []
    })
    .sort((a, b) => a.start - b.start)
  const rows: StructuralRow[] = []
  let previousEnd = -1
  for (const { start, end } of intervals) {
    for (let index = Math.max(start, previousEnd + 1); index <= end; index++) {
      const [b, h] = aligned[index]!
      const row: StructuralRow = [local(b, base), local(h, head)]
      if (row[0] !== null || row[1] !== null) rows.push(row)
    }
    previousEnd = Math.max(previousEnd, end)
  }
  return rows
}

export function sectionItems(
  diff: StructuralDiff,
  file: FileDiffMetadata,
  loaded: LoadedSections,
): SectionItem[] {
  if (loaded.state !== "ready" || loaded.sections.length > 500) return []
  const positions: [Map<number, number>, Map<number, number>] = [new Map(), new Map()]
  diff.alignedLines.forEach(([base, head], i) => {
    if (base !== null) positions[0].set(base, i)
    if (head !== null) positions[1].set(head, i)
  })
  const baseChanged = new Set<number>()
  const headChanged = new Set<number>()
  for (const hunk of diff.hunks)
    for (const row of hunk) {
      if (row.base) baseChanged.add(row.base.line)
      if (row.head) headChanged.add(row.head.line)
    }
  const items: SectionItem[] = []
  let totalLines = 0
  for (const section of loaded.sections) {
    const base = span(
      section.baseRange,
      section.basePath === (diff.previousPath ?? diff.path),
      file.deletionLines.length,
    )
    const head = span(section.headRange, section.headPath === diff.path, file.additionLines.length)
    if (!base && !head) continue
    const rows = cropRows(diff.alignedLines, positions, base, head)
    totalLines += rows.length
    if (totalLines > 40_000) return []
    const old = cropSide(base, baseChanged, file.intraLineRanges?.deletions ?? {})
    const next = cropSide(head, headChanged, file.intraLineRanges?.additions ?? {})
    if (!rows.length) continue
    const built = createStructuralDiff(
      { name: diff.previousPath ?? diff.path, contents: crop(file.deletionLines, base) },
      { name: diff.path, contents: crop(file.additionLines, head) },
      {
        rows,
        changedDeletionLines: old.lines,
        changedAdditionLines: next.lines,
        intraLineRanges: { deletions: old.ranges, additions: next.ranges },
        contextLines: rows.length,
      },
    )
    const hunks = built.hunks.length ? built.hunks : [contextHunk(rows.length)]
    const id = `section:${diff.path}:${section.id}`
    items.push({
      id,
      pin: `${loaded.sourceID}:${loaded.sectionsID}:${section.id}`,
      section,
      base,
      head,
      fileDiff: {
        ...built,
        cacheKey: `${loaded.sectionsID}:${id}`,
        isPartial: true,
        splitLineCount: built.hunks.length ? built.splitLineCount : rows.length,
        unifiedLineCount: built.hunks.length ? built.unifiedLineCount : rows.length,
        hunks: hunks.map((hunk) => ({
          ...hunk,
          additionStart: hunk.additionStart + (head ? head.start - 1 : 0),
          deletionStart: hunk.deletionStart + (base ? base.start - 1 : 0),
        })),
      },
    })
  }
  return items
}

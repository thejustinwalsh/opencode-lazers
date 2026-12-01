import type { DiffLineAnnotation } from "@pierre/diffs"
import type { CodeReviewSection } from "../../contract.ts"

export type SectionRange = NonNullable<Extract<CodeReviewSection, { kind: "symbol" }>["baseRange"]>

export type ReviewSectionAnnotation = {
  sectionID: string
  itemID: string
  sectionKind: CodeReviewSection["kind"]
  name: string
  change?: Extract<CodeReviewSection, { kind: "symbol" }>["change"]
  symbolKind?: Extract<CodeReviewSection, { kind: "symbol" }>["symbolKind"]
  side: "base" | "head"
  sourcePath: string
  range: SectionRange
  basePath: string | null
  headPath: string | null
  baseRange: Extract<CodeReviewSection, { kind: "symbol" }>["baseRange"] | null
  headRange: Extract<CodeReviewSection, { kind: "symbol" }>["headRange"] | null
  additions: number
  deletions: number
}

/** Project producer facts onto their true base/deletion and head/addition line ranges. */
export function sectionAnnotations(
  sections: readonly CodeReviewSection[],
  file: { path: string; basePath: string; headPath: string },
): DiffLineAnnotation<ReviewSectionAnnotation>[] {
  const annotations: DiffLineAnnotation<ReviewSectionAnnotation>[] = []
  for (const section of sections) {
    for (const side of ["base", "head"] as const) {
      const metadata = sectionAnnotation(section, file.path, side)
      if (!metadata || metadata.sourcePath !== file[`${side}Path`]) continue
      annotations.push({
        side: side === "base" ? "deletions" : "additions",
        lineNumber: metadata.range.startLine,
        estimatedHeight: 24,
        metadata,
      })
    }
  }
  return annotations.sort(
    (left, right) =>
      left.lineNumber - right.lineNumber ||
      left.side.localeCompare(right.side) ||
      left.metadata.sectionID.localeCompare(right.metadata.sectionID),
  )
}

export function sectionAnnotation(
  section: CodeReviewSection,
  itemID: string,
  side: ReviewSectionAnnotation["side"],
): ReviewSectionAnnotation | undefined {
  const sourcePath = side === "base" ? section.basePath : section.headPath
  const range = side === "base" ? section.baseRange : section.headRange
  if (!sourcePath || !range) return undefined
  return {
    sectionID: section.id,
    itemID,
    sectionKind: section.kind,
    name: section.kind === "symbol" ? section.name : "Outside declarations",
    ...(section.kind === "symbol"
      ? { change: section.change, symbolKind: section.symbolKind }
      : {}),
    side,
    sourcePath,
    range,
    basePath: section.basePath,
    headPath: section.headPath,
    baseRange: section.baseRange,
    headRange: section.headRange,
    additions: section.additions,
    deletions: section.deletions,
  }
}

export function sectionAnnotationLabel(annotation: ReviewSectionAnnotation): string {
  const range = `${annotation.range.startLine}–${annotation.range.endLine}`
  const change =
    annotation.sectionKind === "symbol"
      ? `${annotation.change} ${annotation.symbolKind} ${annotation.name}`
      : "outside declarations"
  return `${change}, ${annotation.sourcePath}:${range}, +${annotation.additions} −${annotation.deletions}`
}

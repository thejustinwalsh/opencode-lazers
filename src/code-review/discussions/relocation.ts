import { createHash } from "node:crypto"
import type { CodeReviewResolver } from "../comparisons/resolver.ts"
import type { CodeReviewThread, CodeReviewAnchorLocation, CodeReviewRange } from "./contract.ts"
import { assertSameGoalCorrection } from "./correction-link.ts"
import { rangeAtOffset, rangeEvidence, selectSourceRange, sourceRangeOffsets } from "./anchor.ts"
import { isConfidentialSourcePath } from "../comparisons/git.ts"

type Occurrence =
  { status: "missing" } | { status: "ambiguous" } | { status: "unique"; offset: number }
type TargetPath =
  { status: "outdated" } | { status: "ambiguous" } | { status: "located"; path: string }
type RelocatableSymbol = NonNullable<CodeReviewThread["anchor"]["symbol"]> & {
  textHash: string
  range: CodeReviewRange
}

function uniqueOccurrence(haystack: string, needle: string): Occurrence {
  if (!needle) return { status: "missing" }
  const first = haystack.indexOf(needle)
  if (first < 0) return { status: "missing" }
  return haystack.indexOf(needle, first + 1) < 0
    ? { status: "unique", offset: first }
    : { status: "ambiguous" }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

const unavailable: CodeReviewAnchorLocation = { status: "unavailable" }
const outdated: CodeReviewAnchorLocation = { status: "outdated" }
const ambiguous: CodeReviewAnchorLocation = { status: "ambiguous" }

function hasExactSymbolEvidence(anchor: CodeReviewThread["anchor"]): boolean {
  const symbol = anchor.symbol
  return Boolean(symbol?.textHash && symbol.range && symbol.producerVersion && symbol.qualifiedName)
}

type UniqueOffset = Extract<Occurrence, { status: "unique" }>

function uniqueOffset(
  occurrence: Occurrence,
): UniqueOffset | { status: "outdated" } | { status: "ambiguous" } {
  if (occurrence.status === "unique") return occurrence
  if (occurrence.status === "missing") return { status: "outdated" }
  return { status: "ambiguous" }
}

function renameCandidates(
  resolver: CodeReviewResolver,
  comparisonID: string,
  source: CodeReviewThread["anchor"]["source"],
) {
  return resolver.repository.read((db) =>
    db
      .query<{ path: string }, [string, string, string, string, string]>(
        `SELECT path FROM code_review_files
         WHERE project_directory=? AND comparison_id=? AND side=? AND object_id=?
           AND kind='text' AND path<>?
         ORDER BY path LIMIT 2`,
      )
      .all(
        resolver.repository.projectDirectory,
        comparisonID,
        source.side,
        source.revision,
        source.path,
      )
      .filter((row) => !isConfidentialSourcePath(row.path)),
  )
}

function explicitRenameEvidence(
  resolver: CodeReviewResolver,
  comparisonID: string,
  source: CodeReviewThread["anchor"]["source"],
  newPath: string,
): boolean {
  if (source.side !== "base" && source.side !== "head") return false
  const otherSide = source.side === "base" ? "head" : "base"
  const targetAtOldPath = resolver.store.file(comparisonID, source.side, source.path)
  const otherAtOldPath = resolver.store.file(comparisonID, otherSide, source.path)
  const otherAtNewPath = resolver.store.file(comparisonID, otherSide, newPath)
  return (
    !targetAtOldPath?.objectID &&
    otherAtOldPath?.objectID === source.revision &&
    !otherAtNewPath?.objectID
  )
}

function directTargetPath(
  resolver: CodeReviewResolver,
  comparisonID: string,
  source: CodeReviewThread["anchor"]["source"],
): TargetPath | undefined {
  const direct = resolver.store.file(comparisonID, source.side, source.path)
  return direct?.objectID && direct.kind !== "absent"
    ? { status: "located", path: source.path }
    : undefined
}

function renamedTargetPath(
  resolver: CodeReviewResolver,
  comparisonID: string,
  source: CodeReviewThread["anchor"]["source"],
): TargetPath {
  const original = resolver.store.file(source.comparisonID, source.side, source.path)
  if (!original || original.objectID !== source.revision || original.kind !== "text")
    return { status: "outdated" }
  const candidates = renameCandidates(resolver, comparisonID, source)
  if (candidates.length > 1) return { status: "ambiguous" }
  const candidate = candidates[0]
  if (!candidate || !explicitRenameEvidence(resolver, comparisonID, source, candidate.path))
    return { status: "outdated" }
  return { status: "located", path: candidate.path }
}

function targetPath(
  resolver: CodeReviewResolver,
  comparisonID: string,
  source: CodeReviewThread["anchor"]["source"],
): TargetPath {
  return (
    directTargetPath(resolver, comparisonID, source) ??
    renamedTargetPath(resolver, comparisonID, source)
  )
}

function targetComparison(
  resolver: CodeReviewResolver,
  thread: CodeReviewThread,
  targetComparisonID: string,
  signal: AbortSignal,
) {
  const comparison = resolver.store.comparison(targetComparisonID)
  if (!comparison || !comparison.available || comparison.identity.projectID !== resolver.projectID)
    return undefined
  if (comparison.identity.taskID === thread.taskID) return comparison
  try {
    resolver.repository.read((db) =>
      assertSameGoalCorrection(
        db,
        resolver.repository.projectDirectory,
        thread.taskID,
        comparison.identity.taskID,
      ),
    )
    return comparison
  } catch {
    signal.throwIfAborted()
    return undefined
  }
}

function symbolLocation(
  anchor: CodeReviewThread["anchor"],
  originalText: string,
  targetText: string,
  targetSource: CodeReviewThread["anchor"]["source"],
): CodeReviewAnchorLocation | undefined {
  const symbol = anchor.symbol
  if (!hasExactSymbolEvidence(anchor)) return undefined
  if (!symbol) return undefined
  return relocateSymbol(anchor, symbol as RelocatableSymbol, originalText, targetText, targetSource)
}

function relocateSymbol(
  anchor: CodeReviewThread["anchor"],
  symbol: RelocatableSymbol,
  originalText: string,
  targetText: string,
  targetSource: CodeReviewThread["anchor"]["source"],
): CodeReviewAnchorLocation {
  const originalSymbol = selectSourceRange(originalText, symbol.range)
  if (sha256(originalSymbol) !== symbol.textHash) return unavailable
  const found = uniqueOffset(uniqueOccurrence(targetText, originalSymbol))
  if (found.status !== "unique") return found
  const anchorOffsets = sourceRangeOffsets(originalText, anchor.range)
  const symbolOffsets = sourceRangeOffsets(originalText, symbol.range)
  if (anchorOffsets.start < symbolOffsets.start || anchorOffsets.end > symbolOffsets.end)
    return unavailable
  const start = found.offset + anchorOffsets.start - symbolOffsets.start
  const end = found.offset + anchorOffsets.end - symbolOffsets.start
  return { status: "located", source: targetSource, range: rangeAtOffset(targetText, start, end) }
}

function exactRangeLocation(
  anchor: CodeReviewThread["anchor"],
  originalText: string,
  targetText: string,
  targetSource: CodeReviewThread["anchor"]["source"],
): CodeReviewAnchorLocation {
  const evidence = rangeEvidence(originalText, anchor.range)
  const found = uniqueOffset(uniqueOccurrence(targetText, evidence.text))
  if (found.status !== "unique") return found
  return {
    status: "located",
    source: targetSource,
    range: rangeAtOffset(
      targetText,
      found.offset + evidence.selectionStart,
      found.offset + evidence.selectionEnd,
    ),
  }
}

async function locateInPinnedText(
  resolver: CodeReviewResolver,
  thread: CodeReviewThread,
  targetSource: CodeReviewThread["anchor"]["source"],
  signal: AbortSignal,
): Promise<CodeReviewAnchorLocation> {
  try {
    const [originalText, targetText] = await Promise.all([
      resolver.structuralSourceText(thread.anchor.source, signal),
      resolver.structuralSourceText(targetSource, signal),
    ])
    signal.throwIfAborted()
    return (
      symbolLocation(thread.anchor, originalText, targetText, targetSource) ??
      exactRangeLocation(thread.anchor, originalText, targetText, targetSource)
    )
  } catch {
    signal.throwIfAborted()
    return unavailable
  }
}

/** Locate exact unchanged source context; a path move needs unique pinned-object evidence. */
export async function locateReviewAnchor(
  resolver: CodeReviewResolver,
  thread: CodeReviewThread,
  targetComparisonID: string,
  signal: AbortSignal,
): Promise<CodeReviewAnchorLocation> {
  signal.throwIfAborted()
  const anchor = thread.anchor
  if (isConfidentialSourcePath(anchor.source.path)) return unavailable
  const comparison = targetComparison(resolver, thread, targetComparisonID, signal)
  if (!comparison) return unavailable
  const path = targetPath(resolver, targetComparisonID, anchor.source)
  if (path.status === "outdated") return outdated
  if (path.status === "ambiguous") return ambiguous
  let targetSource: typeof anchor.source
  try {
    targetSource = resolver.sourceIdentity(comparison, anchor.source.side, path.path)
  } catch {
    signal.throwIfAborted()
    return unavailable
  }
  return locateInPinnedText(resolver, thread, targetSource, signal)
}

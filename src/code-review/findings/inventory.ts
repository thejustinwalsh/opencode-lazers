import type { CodeReviewComparison, CodeReviewHunk, CodeReviewSide } from "../contract.ts"
import type { CodeReviewResolver } from "../comparisons/resolver.ts"
import { isConfidentialSourcePath } from "../comparisons/git.ts"
import type { ChangedLineRange } from "../providers/jscpd/contract.ts"
import type { GitleaksChangedFile } from "../providers/gitleaks/contract.ts"
import type { FindingLocation } from "./contract.ts"
import { redactReviewText } from "../discussions/privacy.ts"

const FILE_LIMIT = 1024
const FILE_BYTES = 512_000
const INPUT_BYTES = 12_000_000

export class FindingInventory {
  constructor(
    readonly resolver: CodeReviewResolver,
    readonly comparison: CodeReviewComparison,
  ) {}

  paths(side: CodeReviewSide, changedOnly: boolean) {
    const { resolver, comparison } = this
    const rows = resolver.repository.read((db) =>
      db
        .query<{ path: string }, [string, string, string, number, number]>(
          `SELECT path FROM code_review_files
           WHERE project_directory=? AND comparison_id=? AND side=?
             AND (?=0 OR changed=1)
           ORDER BY path LIMIT ?`,
        )
        .all(
          resolver.repository.projectDirectory,
          comparison.identity.comparisonID,
          side,
          Number(changedOnly),
          FILE_LIMIT + 1,
        ),
    )
    return {
      paths: rows.slice(0, FILE_LIMIT).map((row) => row.path),
      complete: rows.length <= FILE_LIMIT,
    }
  }

  typeScriptPaths(side: "base" | "head") {
    const { resolver, comparison } = this
    const scope = [
      resolver.repository.projectDirectory,
      comparison.identity.comparisonID,
      side,
    ] as const
    return resolver.repository.read((db) => {
      const rows = db
        .query<{ path: string; kind: "source" | "package" }, [string, string, string, number]>(
          `SELECT path, CASE WHEN path = 'package.json' OR path GLOB '*/package.json'
           THEN 'package' ELSE 'source' END AS kind
         FROM code_review_files
         WHERE project_directory=? AND comparison_id=? AND side=? AND code_review_files.kind <> 'absent'
           AND (path = 'package.json' OR path GLOB '*/package.json'
             OR lower(path) GLOB '*.[jt]s' OR lower(path) GLOB '*.[jt]sx'
             OR lower(path) GLOB '*.[cm][jt]s')
         ORDER BY path LIMIT ?`,
        )
        .all(...scope, FILE_LIMIT + 1)
      // Historical capture records a row on each side even for an absent path.
      const count = db
        .query<{ n: number }, [string, string, string]>(
          `SELECT count(*) AS n FROM code_review_files
         WHERE project_directory=? AND comparison_id=? AND side=?`,
        )
        .get(...scope)?.n
      return {
        files: rows.slice(0, FILE_LIMIT),
        complete: rows.length <= FILE_LIMIT && count === comparison.fileCount,
      }
    })
  }

  file(side: CodeReviewSide, path: string) {
    return this.resolver.store.file(this.comparison.identity.comparisonID, side, path)
  }

  uniqueObjectPath(side: CodeReviewSide, objectID: string) {
    const { resolver, comparison } = this
    const rows = resolver.repository.read((db) =>
      db
        .query<{ path: string }, [string, string, CodeReviewSide, string]>(
          `SELECT path FROM code_review_files
         WHERE project_directory=? AND comparison_id=? AND side=? AND object_id=?
         LIMIT 2`,
        )
        .all(
          resolver.repository.projectDirectory,
          comparison.identity.comparisonID,
          side,
          objectID,
        ),
    )
    return rows.length === 1 ? rows[0]?.path : undefined
  }

  location(
    side: CodeReviewSide,
    path: string,
    startLine?: number,
    endLine = startLine,
  ): FindingLocation | undefined {
    const file = this.file(side, path)
    if (!file?.objectID || isConfidentialSourcePath(path) || redactReviewText(path) !== path)
      return undefined
    const taskIDs = file.attributionTaskIDs
    return {
      source: this.resolver.sourceIdentity(this.comparison, side, path),
      range: startLine && endLine ? { startLine, endLine } : null,
      taskIDs,
    }
  }

  /** Each analyzer gets an independent, bounded read budget. Sources never enter the page cache. */
  reader() {
    let remaining = INPUT_BYTES
    return async (side: "base" | "head", path: string, signal: AbortSignal) => {
      signal.throwIfAborted()
      const file = this.file(side, path)
      if (!file?.objectID || file.kind === "absent") return { status: "absent" as const }
      if (
        !["text", "unknown"].includes(file.kind) ||
        isConfidentialSourcePath(path) ||
        file.size === null ||
        file.size > FILE_BYTES ||
        file.size > remaining
      )
        return { status: "unavailable" as const }
      remaining -= file.size
      try {
        const source = this.resolver.sourceIdentity(this.comparison, side, path)
        const content = await this.resolver.structuralSourceText(source, signal)
        return { status: "present" as const, content }
      } catch {
        signal.throwIfAborted()
        return { status: "unavailable" as const }
      }
    }
  }
}

function headChanges(path: string, hunks: readonly CodeReviewHunk[]) {
  const ranges: ChangedLineRange[] = []
  let delta = 0
  for (const { baseStart, baseEnd, headStart, headEnd } of hunks) {
    // The stored inclusive endpoints represent both a zero-line anchor and a one-line
    // span as start === end. At a zero-context hunk the preceding unchanged prefix is
    // aligned, so the offset from the running line delta identifies the empty side.
    const offset = baseStart - headStart - delta
    if (offset === 1 && headStart === headEnd) {
      delta += baseEnd - baseStart + 1
      continue
    }
    if (headStart < 1 || (offset !== 0 && !(offset === -1 && baseStart === baseEnd)))
      return undefined
    const baseCount = offset === -1 ? 0 : baseEnd - baseStart + 1
    delta += baseCount - (headEnd - headStart + 1)
    ranges.push({ path, startLine: headStart, endLine: headEnd })
  }
  return ranges
}

export function changedFiles(inventory: FindingInventory) {
  const selected = inventory.paths("head", true)
  let complete = selected.complete
  const changedLines: ChangedLineRange[] = []
  const files = selected.paths.flatMap((path): GitleaksChangedFile[] => {
    const file = inventory.file("head", path)
    if (!file || file.status === "conflicted" || file.status === "unchanged") return []
    const status = file.status === "deleted" ? "removed" : file.status
    const binary = file.kind === "binary" || inventory.file("base", path)?.kind === "binary"
    if (status !== "removed" && !binary) {
      const ranges = headChanges(path, file.hunks)
      if (ranges) changedLines.push(...ranges)
      else complete = false
    }
    return [{ path, status, binary }]
  })
  return { files, changedLines, complete }
}

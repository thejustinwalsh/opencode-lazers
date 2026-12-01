import type { CodeReviewComparison, CodeReviewSide } from "../contract.ts"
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

  file(side: CodeReviewSide, path: string) {
    return this.resolver.store.file(this.comparison.identity.comparisonID, side, path)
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

export function changedFiles(inventory: FindingInventory) {
  const selected = inventory.paths("head", true)
  const changedLines: ChangedLineRange[] = []
  const files = selected.paths.flatMap((path): GitleaksChangedFile[] => {
    const file = inventory.file("head", path)
    if (!file || file.status === "conflicted" || file.status === "unchanged") return []
    const status = file.status === "deleted" ? "removed" : file.status
    const binary = file.kind === "binary" || inventory.file("base", path)?.kind === "binary"
    if (status !== "removed" && !binary) {
      for (const hunk of file.hunks) {
        if (hunk.headStart > 0)
          changedLines.push({ path, startLine: hunk.headStart, endLine: hunk.headEnd })
      }
    }
    return [{ path, status, binary }]
  })
  return { files, changedLines, complete: selected.complete }
}

import type { ReviewAnchor } from "../model/anchor.ts"
import { sourceIdentity } from "../model/files.ts"
import { excerptOf } from "../model/source-text.ts"
import { sourceRangeForSelection } from "../model/selection.ts"
import type { CodeSelection } from "../model/selection.ts"
import type { ReviewSession } from "../session.ts"

/** Pin a readable code selection to the exact source identity and text range. */
export function selectionAnchor(
  session: ReviewSession | undefined,
  selection: CodeSelection | undefined,
): ReviewAnchor | undefined {
  if (!session || !selection) return undefined
  const file = session.file(selection.path)
  const texts = session.textsOf(selection.path)
  const side = selection.side === "base" ? file?.base : file?.head
  const text = selection.side === "base" ? texts?.base : texts?.head
  if (!file || !side || text === null || text === undefined) return undefined
  const range = sourceRangeForSelection(text, selection)
  const sourcePath =
    selection.side === "base"
      ? file.baseInventory.path || file.path
      : file.headInventory.path || file.path
  const identity = session.comparison.identity
  return {
    source: sourceIdentity(session.comparison, file.path, side, sourcePath),
    baseRevision: identity.baseRevision,
    headRevision: identity.headRevision,
    snapshotID: identity.snapshotID,
    startLine: selection.startLine,
    endLine: selection.endLine,
    ...(range ? { range } : {}),
    ...(selection.startChar !== undefined && selection.endChar !== undefined
      ? { startChar: selection.startChar, endChar: selection.endChar }
      : {}),
    excerpt: excerptOf(text, selection),
    createdAt: Math.floor(Date.now() / 1000),
  }
}

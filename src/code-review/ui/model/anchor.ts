import type { ComposerNote, ComposerQuote } from "@opencode/plugin/gui"
import type { CodeReviewRange } from "../../discussions/contract.ts"
import type { CodeReviewMode, CodeReviewSourceIdentity } from "../../contract.ts"

/**
 * A selection pinned to the exact source it was made on: the comparison's identity and revisions,
 * one side's path and content object, an inclusive line range and the selected text itself. A
 * historical, base-side or deleted selection keeps its quote; nothing re-reads today's file at an
 * old line number. It identifies source; it is not evidence or an acceptance gate.
 */
export type ReviewAnchor = {
  source: CodeReviewSourceIdentity
  baseRevision: string | null
  headRevision: string | null
  snapshotID: string | null
  startLine: number
  endLine: number
  range?: CodeReviewRange
  /** Character offsets on the first and last line when the reader selected text, not whole lines. */
  startChar?: number
  endChar?: number
  excerpt: string
  /** Unix seconds. */
  createdAt: number
}

/** The comparison request a link reopens. Live snapshots resolve to the current snapshot. */
export type ReviewRequest = {
  mode: CodeReviewMode
  attemptID?: string
  baseAttemptID?: string
  headAttemptID?: string
  baseComparisonID?: string
  headComparisonID?: string
  comparisonID?: string
  planID?: string
}

const SIDE_WORDS: Record<CodeReviewSourceIdentity["side"], string> = {
  base: "before the change",
  head: "after the change",
  staged: "staged in the workspace",
  unstaged: "an uncommitted workspace edit",
  untracked: "untracked in the workspace",
}

export const lineSpan = (anchor: Pick<ReviewAnchor, "startLine" | "endLine">) =>
  anchor.startLine === anchor.endLine
    ? `line ${anchor.startLine}`
    : `lines ${anchor.startLine}–${anchor.endLine}`

export type DiscussIntent = "ask" | "fix"

/**
 * What the composer receives for a selection: the exact quoted text (it survives the draft and the
 * sent message), and a note whose subject pins the comparison and source so the Architect reads the
 * code the reader saw. Neither sends anything.
 */
export function composerParts(input: {
  anchor: ReviewAnchor
  intent: DiscussIntent
  reference: string
  title: string
  origin: string
  href: string
  id: string
}): { quote: ComposerQuote; note: ComposerNote } {
  const { anchor } = input
  const where = `${anchor.source.path} ${lineSpan(anchor)}`
  const side = SIDE_WORDS[anchor.source.side]
  const pinned = [
    `task ${input.reference} (${anchor.source.taskID})`,
    `${anchor.source.mode} comparison ${anchor.source.comparisonID}`,
    anchor.baseRevision ? `base ${anchor.baseRevision}` : undefined,
    anchor.headRevision ? `head ${anchor.headRevision}` : undefined,
    anchor.snapshotID ? `workspace snapshot ${anchor.snapshotID}` : undefined,
    `${anchor.source.side} side of ${anchor.source.path} at object ${anchor.source.revision}`,
    `${lineSpan(anchor)}`,
  ]
    .filter(Boolean)
    .join("; ")
  const ask =
    input.intent === "fix"
      ? "The user requests a correction to this code"
      : "The user asks about this code"
  return {
    quote: {
      type: "quote",
      commentID: `${input.id}:quote`,
      text: anchor.excerpt,
      source: {
        label: `${input.reference} · ${where}`,
        icon: "code",
        subject: `${where} (${side}) in the review of ${input.reference}`,
      },
    },
    note: {
      type: "note",
      origin: input.origin,
      commentID: `${input.id}:note`,
      label: `${input.reference} · ${where}`,
      title: input.title,
      subtitle: input.intent === "fix" ? "Requested fix" : "Review question",
      icon: input.intent === "fix" ? "pencil-line" : "speech-bubble",
      subject: `${ask}, selected in the LAZERS review (${pinned}). Read this pinned source, not the current file at these lines.`,
      comment: "",
      href: input.href,
    },
  }
}

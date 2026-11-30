import type { Database } from "bun:sqlite"
import { patternMatches } from "../scope.ts"
import type { ScopeModel } from "../scope.ts"
import { TaskProposalSchema } from "../../task.ts"

/**
 * The cumulative `SCOPE_AMENDED` payload fields that decide the edit scope in force. An additive
 * amendment carries `writeScope` (original patterns are added back). A narrowing replaces the
 * edit scope: `baseline` marks the replacement patterns that count as authored rather than
 * amended (so they release nothing), and `narrowing.reservation` is the effective reservation
 * just before the amendment, held while a live writer still lacks its instruction. Later additive
 * amendments carry `baseline` forward and re-base `narrowing.reservation` on the reservation in
 * force before them, so a confirmed narrowing's released original never returns.
 */
export type ScopeAmendmentRecord = {
  writeScope?: readonly string[]
  baseline?: readonly string[]
  narrowing?: { reservation: readonly string[]; effectIDs: readonly string[] }
}

/** The edit scope in force: original plus amendment, or the amendment alone once narrowed. */
export function amendedEditScope(
  original: readonly string[],
  amendment: ScopeAmendmentRecord | undefined,
): string[] {
  if (amendment?.baseline) return [...new Set(amendment.writeScope ?? [])]
  return [...new Set([...original, ...(amendment?.writeScope ?? [])])]
}

/** The edit patterns that count as authored (not amended): the original, or the narrowed baseline. */
export function authoredEditScope(
  original: readonly string[],
  amendment: ScopeAmendmentRecord | undefined,
): readonly string[] {
  return amendment?.baseline ?? original
}

/** The same current scope for enforcement, reservations and worker-facing instructions. */
export function effectiveScopeModel(
  fields: {
    writeScope: readonly string[]
    createScope: readonly { path: string; purpose: string }[]
    protectedScope: readonly string[]
  },
  amendment?: ScopeAmendmentRecord,
): ScopeModel {
  const edit = TaskProposalSchema.shape.writeScope.parse(
    amendedEditScope(fields.writeScope, amendment),
  )
  const original = new Set(authoredEditScope(fields.writeScope, amendment))
  const amended = edit.filter((pattern) => !original.has(pattern))
  return {
    edit,
    amended,
    create: fields.createScope,
    protected: fields.protectedScope,
    released: amended.filter((pattern) => !/[*?{}[\]!]/.test(pattern)),
    ...(amendment?.baseline ? { strict: true } : {}),
  }
}

/**
 * What the task reserves: its current reservation, plus the reservation held before a narrowing
 * while some live writer still lacks the narrowed instruction (`narrowingDelivered`).
 */
export function heldReservation(
  current: readonly string[],
  amendment: ScopeAmendmentRecord | undefined,
  delivered: () => boolean,
): string[] {
  const narrowing = amendment?.narrowing
  if (!narrowing || delivered()) return [...current]
  return [...new Set([...current, ...narrowing.reservation])]
}

/**
 * Live attempts of the task whose newest scope instruction is not natively confirmed: still
 * intended or uncertain, or settled without delivery (skipped, failed). A live attempt with no
 * scope instruction started from (or will be prompted with) the current task instructions.
 * A takeover attempt has no native worker to instruct.
 */
const UNCONFIRMED_LIVE_ATTEMPTS = `
  SELECT a.id,e.state FROM runner_attempts a
  JOIN runner_effects e ON e.rowid=(SELECT MAX(x.rowid) FROM runner_effects x
    WHERE x.attempt_id=a.id AND x.kind='scope-instruction')
  WHERE a.task_id=? AND a.state IN ('preparing','running','verifying')
    AND json_extract(a.policy,'$.takeover') IS NULL
    AND NOT (e.state='completed' AND COALESCE(json_extract(e.receipt,'$.nativeEntryConfirmed'),0)=1)
  ORDER BY a.rowid LIMIT 100`

/** The live attempts still owed the current scope instruction (a task has very few live attempts). */
export function unconfirmedScopeAttempts(
  db: Database,
  taskID: string,
): { id: string; state: string }[] {
  return db.query<{ id: string; state: string }, [string]>(UNCONFIRMED_LIVE_ATTEMPTS).all(taskID)
}

/** Whether every live writer of the task holds its current scope instruction. */
export function narrowingDelivered(db: Database, taskID: string): boolean {
  return unconfirmedScopeAttempts(db, taskID).length === 0
}

const WILDCARD = /[*?{}[\]!]/

/** `dir/**` names the literal folder `dir`; `**` the whole repository. */
function subtreeRoot(pattern: string): string | undefined {
  if (pattern === "**") return ""
  if (!pattern.endsWith("/**")) return undefined
  const root = pattern.slice(0, -3)
  return root && !WILDCARD.test(root) ? root : undefined
}

/** A replacement pattern is an exact file or a literal folder subtree; anything else is ambiguous. */
function replacementForm(pattern: string): "file" | "subtree" | undefined {
  if (pattern.endsWith("/")) return undefined
  if (!WILDCARD.test(pattern)) return "file"
  return subtreeRoot(pattern) !== undefined ? "subtree" : undefined
}

/** Whether an authorized pattern provably covers a replacement pattern. */
function covers(authorized: string, replacement: string): boolean {
  if (authorized === replacement) return true
  if (replacementForm(replacement) === "file") return patternMatches(authorized, replacement)
  const outer = subtreeRoot(authorized)
  const inner = subtreeRoot(replacement)!
  return outer !== undefined && (outer === "" || inner === outer || inner.startsWith(`${outer}/`))
}

/**
 * Why a replacement is not a provable narrowing of the authorized edit scope, if it is not. Each
 * pattern must be an exact file or a `dir/**` subtree that an authorized pattern covers. Glob
 * subsets are not proved; they are refused as ambiguous.
 */
export function narrowingProblem(
  replacement: readonly string[],
  authorized: readonly string[],
): string | undefined {
  const ambiguous = replacement.filter((pattern) => !replacementForm(pattern))
  if (ambiguous.length)
    return `Scope replacement accepts exact files or literal folder subtrees (dir/**) only; ambiguous: ${JSON.stringify(ambiguous)}`
  const widening = replacement.filter(
    (pattern) => !authorized.some((existing) => covers(existing, pattern)),
  )
  if (widening.length)
    return `Scope replacement only narrows the current edit scope; not covered by it: ${JSON.stringify(widening)}. Widen with scopeAdditions instead.`
  return undefined
}

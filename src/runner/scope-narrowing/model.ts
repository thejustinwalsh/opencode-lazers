import type { Database } from "bun:sqlite"
import { patternMatches } from "../scope.ts"

/**
 * The cumulative `SCOPE_AMENDED` payload fields that decide the edit scope in force. An additive
 * amendment carries `writeScope` (original patterns are added back). A narrowing replaces the
 * edit scope: `baseline` marks the replacement patterns that count as authored rather than
 * amended (so they release nothing), and `narrowing` keeps the reservation held before it until
 * every instruction effect that tells the active worker about it completed. Later additive
 * amendments carry both forward.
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

/**
 * What the task reserves: its current reservation, plus the reservation held before a narrowing
 * whose instruction delivery has not completed (intended, uncertain or failed keeps it held).
 */
export function heldReservation(
  current: readonly string[],
  amendment: ScopeAmendmentRecord | undefined,
  delivered: (effectIDs: readonly string[]) => boolean,
): string[] {
  const narrowing = amendment?.narrowing
  if (!narrowing || delivered(narrowing.effectIDs)) return [...current]
  return [...new Set([...current, ...narrowing.reservation])]
}

/** Whether every listed effect completed: a narrowing's instruction reached each worker. */
export function effectsCompleted(db: Database, effectIDs: readonly string[]): boolean {
  if (!effectIDs.length) return true
  const row = db
    .query<{ n: number }, [string]>(
      "SELECT COUNT(*) AS n FROM runner_effects WHERE state='completed' AND id IN (SELECT value FROM json_each(?))",
    )
    .get(JSON.stringify(effectIDs))
  return (row?.n ?? 0) === new Set(effectIDs).size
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

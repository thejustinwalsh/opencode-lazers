import { CODE_REVIEW_CONTRACT_VERSION } from "../../contract.ts"
import type {
  CodeReviewComparison,
  CodeReviewFileKind,
  CodeReviewFileStatus,
  CodeReviewHunk,
  CodeReviewSide,
  CodeReviewSourceIdentity,
} from "../../contract.ts"

/** One side of a reviewed file: exactly the tuple a pinned source read takes. */
export type SideSource = {
  side: CodeReviewSide
  /** The content object identity on that side (`object_id`), never a Git ref or a workspace path. */
  revision: string
  kind: CodeReviewFileKind
  size: number | null
}

/** Exact inventory metadata used to validate the server's structural source digest. */
export type SideInventory = {
  side: CodeReviewSide
  path: string
  mode: string | null
  objectID: string | null
  size: number | null
  kind: CodeReviewFileKind
  status: CodeReviewFileStatus
}

/**
 * One file of a comparison as the reader sees it: what the displayed base had, what the displayed
 * head has, and how they differ. `base`/`head` are null where the file is absent on that side.
 */
export type ReviewFile = {
  path: string
  status: CodeReviewFileStatus | "unavailable"
  baseSide: CodeReviewSide
  headSide: CodeReviewSide
  baseInventory: SideInventory
  headInventory: SideInventory
  /** A keyed Live base lookup failed; it is not evidence that the path was absent. */
  baseUnavailable?: true
  base: SideSource | null
  head: SideSource | null
  /** Git hunks of the comparison side, base→head, when the comparison has one layer. */
  hunks: readonly CodeReviewHunk[]
  /** Plan tasks whose diffs touched this file (file-level, not line authorship). */
  attributionTaskIDs: readonly string[]
}

/** A `codeReview.files` row as the stream decodes it. */
export type FileRow = Record<string, unknown>

export function effectiveReviewStatus(
  status: ReviewFile["status"] | undefined,
  sourceUnavailable: boolean,
): ReviewFile["status"] {
  return sourceUnavailable ? "unavailable" : (status ?? "modified")
}

const text = (value: unknown) => (typeof value === "string" ? value : null)
const int = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null)
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []
const hunksOf = (value: unknown): CodeReviewHunk[] =>
  Array.isArray(value)
    ? value.filter(
        (entry): entry is CodeReviewHunk =>
          typeof entry === "object" &&
          entry !== null &&
          ["baseStart", "baseEnd", "headStart", "headEnd"].every(
            (key) => typeof (entry as Record<string, unknown>)[key] === "number",
          ),
      )
    : []

const STATUSES = new Set<CodeReviewFileStatus>([
  "unchanged",
  "added",
  "deleted",
  "modified",
  "conflicted",
])
const KINDS = new Set<CodeReviewFileKind>([
  "text",
  "binary",
  "symlink",
  "submodule",
  "absent",
  "unknown",
])

/** The source of one row's side; null when the file is absent there. */
export function sideOf(row: FileRow | undefined): SideSource | null {
  if (!row) return null
  const revision = text(row.object_id)
  const kind = text(row.kind) as CodeReviewFileKind | null
  const side = text(row.side) as CodeReviewSide | null
  if (!revision || !side || !kind || kind === "absent" || !KINDS.has(kind)) return null
  return { side, revision, kind, size: int(row.size) }
}

/** The sides that hold the displayed head for a comparison, newest layer first. */
export function headSides(comparison: Pick<CodeReviewComparison, "identity" | "sides">) {
  if (comparison.identity.mode !== "live") return ["head"] as const
  // The workspace as captured: untracked files, then the tracked tree with staged and unstaged edits.
  return (["untracked", "unstaged", "staged", "head"] as const).filter((side) =>
    comparison.sides.includes(side),
  )
}

/**
 * Joins the base rows with the displayed head rows by path. Every path that changed in any head
 * layer is listed once, in path order; a path's head is its newest layer.
 */
export function joinFiles(
  comparison: Pick<CodeReviewComparison, "identity" | "sides">,
  base: ReadonlyMap<string, FileRow>,
  heads: ReadonlyMap<CodeReviewSide, ReadonlyMap<string, FileRow>>,
  unavailableBase: ReadonlySet<string> = new Set(),
): ReviewFile[] {
  const layers = headSides(comparison)
  const paths = new Set<string>()
  for (const side of layers) for (const path of heads.get(side)?.keys() ?? []) paths.add(path)
  return [...paths].toSorted().flatMap((path) => {
    const file = joinPath(comparison, path, base, heads, layers, unavailableBase)
    return file ? [file] : []
  })
}

/** A context file requested by exact key, not a row from the changed-files listing. */
export function unchangedReviewFile(
  comparison: CodeReviewComparison,
  path: string,
  baseRow: FileRow,
  headRow: FileRow,
): ReviewFile | undefined {
  const baseSide = sideOf(baseRow)
  const headSide = sideOf(headRow)
  if (!baseSide || !headSide || baseSide.revision !== headSide.revision) return undefined
  return makeReviewFile(
    comparison,
    path,
    { baseRow, headRow, baseSide, headSide },
    "unchanged",
    false,
    ["head"],
  )
}

function joinPath(
  comparison: Pick<CodeReviewComparison, "identity" | "sides">,
  path: string,
  base: ReadonlyMap<string, FileRow>,
  heads: ReadonlyMap<CodeReviewSide, ReadonlyMap<string, FileRow>>,
  layers: readonly CodeReviewSide[],
  unavailableBase: ReadonlySet<string>,
): ReviewFile | undefined {
  const rows = rowsAtPath(path, base, heads, layers)
  const baseUnavailable = unavailableBase.has(path)
  if (!rows.baseSide && !rows.headSide && !baseUnavailable) return undefined
  return reviewFile(comparison, path, rows, baseUnavailable, layers)
}

type PathRows = {
  baseRow: FileRow | undefined
  headRow: FileRow | undefined
  baseSide: SideSource | null
  headSide: SideSource | null
}

function rowsAtPath(
  path: string,
  base: ReadonlyMap<string, FileRow>,
  heads: ReadonlyMap<CodeReviewSide, ReadonlyMap<string, FileRow>>,
  layers: readonly CodeReviewSide[],
): PathRows {
  const baseRow = base.get(path)
  const headRow = layers.map((side) => heads.get(side)?.get(path)).find(Boolean)
  return { baseRow, headRow, baseSide: sideOf(baseRow), headSide: sideOf(headRow) }
}

function reviewFile(
  comparison: Pick<CodeReviewComparison, "identity" | "sides">,
  path: string,
  rows: PathRows,
  baseUnavailable: boolean,
  layers: readonly CodeReviewSide[],
): ReviewFile | undefined {
  const status = fileStatus(comparison, rows, baseUnavailable)
  if (status === "unchanged") return undefined
  return makeReviewFile(comparison, path, rows, status, baseUnavailable, layers)
}

function makeReviewFile(
  comparison: Pick<CodeReviewComparison, "identity" | "sides">,
  path: string,
  rows: PathRows,
  status: ReviewFile["status"],
  baseUnavailable: boolean,
  layers: readonly CodeReviewSide[],
): ReviewFile {
  const { baseRow, headRow, baseSide, headSide } = rows
  const baseSideID = sideValue(baseRow, "base")
  const headSideID = sideValue(headRow, layers[0] ?? "head")
  return {
    path,
    status,
    baseSide: baseSideID,
    headSide: headSideID,
    baseInventory: inventoryOf(baseRow, baseSideID),
    headInventory: inventoryOf(headRow, headSideID),
    ...unavailableMetadata(baseUnavailable),
    base: baseSide,
    head: headSide,
    hunks: comparisonHunks(comparison, headRow, baseRow),
    attributionTaskIDs: strings(headRow?.attribution_task_ids ?? baseRow?.attribution_task_ids),
  }
}

function unavailableMetadata(baseUnavailable: boolean): { baseUnavailable?: true } {
  return baseUnavailable ? { baseUnavailable: true } : {}
}

function comparisonHunks(
  comparison: Pick<CodeReviewComparison, "identity">,
  headRow: FileRow | undefined,
  baseRow: FileRow | undefined,
) {
  return comparison.identity.mode === "live" ? [] : hunksOf(headRow?.hunks ?? baseRow?.hunks)
}

function fileStatus(
  comparison: Pick<CodeReviewComparison, "identity">,
  rows: PathRows,
  baseUnavailable: boolean,
): ReviewFile["status"] {
  if (baseUnavailable) return "unavailable"
  return displayedStatus(comparison, rows.baseSide, rows.headSide, rows.headRow)
}

function sideValue(row: FileRow | undefined, fallback: CodeReviewSide): CodeReviewSide {
  const side = text(row?.side)
  return side && ["base", "head", "staged", "unstaged", "untracked"].includes(side)
    ? (side as CodeReviewSide)
    : fallback
}

function inventoryOf(row: FileRow | undefined, side: CodeReviewSide): SideInventory {
  return {
    side,
    path: text(row?.path) ?? "",
    mode: text(row?.mode),
    objectID: text(row?.object_id),
    size: int(row?.size),
    kind: inventoryKind(row),
    status: inventoryStatus(row),
  }
}

function inventoryKind(row: FileRow | undefined): CodeReviewFileKind {
  const value = text(row?.kind) as CodeReviewFileKind | null
  return value && KINDS.has(value) ? value : "absent"
}

function inventoryStatus(row: FileRow | undefined): CodeReviewFileStatus {
  const value = text(row?.status) as CodeReviewFileStatus | null
  return value && STATUSES.has(value) ? value : "unchanged"
}

function displayedStatus(
  comparison: Pick<CodeReviewComparison, "identity">,
  base: SideSource | null,
  head: SideSource | null,
  headRow: FileRow | undefined,
): CodeReviewFileStatus {
  const recorded = text(headRow?.status) as CodeReviewFileStatus | null
  if (recorded === "conflicted") return "conflicted"
  // One layer: the row's status is base→head already.
  if (comparison.identity.mode !== "live" && recorded && STATUSES.has(recorded)) return recorded
  // Live layers record status against the layer below; the displayed change is base→workspace.
  if (!base) return head ? "added" : "unchanged"
  if (!head) return "deleted"
  return base.revision === head.revision ? "unchanged" : "modified"
}

/** The pinned source identity of one side of a file in a comparison. */
export function sourceIdentity(
  comparison: Pick<CodeReviewComparison, "identity">,
  path: string,
  source: SideSource,
  sourcePath = path,
): CodeReviewSourceIdentity {
  const identity = comparison.identity
  return {
    version: CODE_REVIEW_CONTRACT_VERSION,
    projectID: identity.projectID,
    taskID: identity.taskID,
    planID: identity.planID,
    attemptID: identity.attemptID,
    comparisonID: identity.comparisonID,
    mode: identity.mode,
    side: source.side,
    path: sourcePath,
    revision: source.revision,
  }
}

/** A file whose sides can be read as text (others list without code). */
export const readable = (file: ReviewFile) =>
  file.status !== "unavailable" &&
  (!file.base || file.base.kind === "text" || file.base.kind === "unknown") &&
  (!file.head || file.head.kind === "text" || file.head.kind === "unknown")

/** The short name of a path and its folder, for a narrow row. */
export function splitPath(path: string): { name: string; folder: string } {
  const slash = path.lastIndexOf("/")
  return slash < 0
    ? { name: path, folder: "" }
    : { name: path.slice(slash + 1), folder: path.slice(0, slash) }
}

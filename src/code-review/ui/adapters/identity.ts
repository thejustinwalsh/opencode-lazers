import type { CodeReviewComparisonIdentity, CodeReviewSourceIdentity } from "../../contract.ts"
import type { SideInventory } from "../model/files.ts"

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(",")}}`
  }
  const encoded = JSON.stringify(value)
  if (encoded === undefined) throw new Error("Identity requires JSON")
  return encoded
}

/** Match the server's canonical SHA-256 fingerprint without importing Node crypto into the GUI. */
export async function reviewFingerprint(value: unknown): Promise<string | undefined> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) return undefined
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(canonical(value)))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

export function structuralSourceReference(
  inventory: SideInventory,
  source: CodeReviewSourceIdentity | null,
) {
  return {
    side: inventory.side,
    path: inventory.path,
    kind: inventory.kind,
    mode: inventory.mode,
    objectID: inventory.objectID,
    size: inventory.size,
    status: inventory.status,
    source,
  }
}

/** Compare every pinned source field; a revision string alone is not a source identity. */
export function sameSourceIdentity(
  actual: CodeReviewSourceIdentity | null | undefined,
  expected: CodeReviewSourceIdentity | null,
): actual is CodeReviewSourceIdentity | null {
  if (actual === null || expected === null) return actual === expected
  if (actual === undefined) return false
  return (
    actual.version === expected.version &&
    actual.projectID === expected.projectID &&
    actual.taskID === expected.taskID &&
    actual.planID === expected.planID &&
    actual.attemptID === expected.attemptID &&
    actual.comparisonID === expected.comparisonID &&
    actual.mode === expected.mode &&
    actual.side === expected.side &&
    actual.path === expected.path &&
    actual.revision === expected.revision
  )
}

/** Comparison identity equality includes nullable lineage and all revision fields. */
export function sameComparisonIdentity(
  actual: CodeReviewComparisonIdentity | null | undefined,
  expected: CodeReviewComparisonIdentity,
): actual is CodeReviewComparisonIdentity {
  if (!actual) return false
  return (
    actual.version === expected.version &&
    actual.comparisonID === expected.comparisonID &&
    actual.projectID === expected.projectID &&
    actual.taskID === expected.taskID &&
    actual.planID === expected.planID &&
    actual.attemptID === expected.attemptID &&
    actual.mode === expected.mode &&
    actual.baseRevision === expected.baseRevision &&
    actual.headRevision === expected.headRevision &&
    actual.snapshotID === expected.snapshotID &&
    actual.capturedAt === expected.capturedAt &&
    actual.attribution === expected.attribution
  )
}

import { isDeepStrictEqual } from "node:util"
import { fingerprint } from "../../identity.ts"
import { checkSucceeded } from "../checks.ts"
import { checkResourcesSettled } from "../artifacts.ts"
import type { RunnerCheckReceipt } from "../artifacts.ts"
import { FINGERPRINT_V2_PREFIX } from "../identity-store.ts"
import { sameVerificationCheckIdentity } from "../runtime-helpers.ts"
import type { AdoptionCheckRow, AdoptionRow, RunnerStore } from "../store.ts"

type AdoptionCheck = { id: string; command: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function validReceiptFields(value: Record<string, unknown>): boolean {
  return (
    typeof value.id === "string" &&
    typeof value.command === "string" &&
    typeof value.cwd === "string" &&
    typeof value.artifact === "string" &&
    typeof value.inputIdentity === "string" &&
    typeof value.environmentIdentity === "string" &&
    typeof value.timedOut === "boolean" &&
    (typeof value.exitCode === "number" || value.exitCode === null)
  )
}

function receiptFrom(row: AdoptionCheckRow): RunnerCheckReceipt | undefined {
  if (!row.receipt) return undefined
  try {
    const value: unknown = JSON.parse(row.receipt)
    return isRecord(value) && validReceiptFields(value)
      ? (value as unknown as RunnerCheckReceipt)
      : undefined
  } catch {
    return undefined
  }
}

function adoptionCheckIdentity(
  store: RunnerStore,
  adoption: AdoptionRow,
  row: AdoptionCheckRow,
  phase: AdoptionCheckRow["phase"],
  recordedCheck: unknown,
  authoredCheck: AdoptionCheck,
) {
  const identity = {
    adoptionID: adoption.id,
    adoptionInputFingerprint: adoption.input_fingerprint,
    phase,
    check: recordedCheck,
    workspace: row.workspace,
    artifact: row.artifact,
    environmentIdentity: row.environment_identity,
  }
  return [
    fingerprint(identity),
    fingerprint({ ...identity, authoredCheck }),
    `${FINGERPRINT_V2_PREFIX}${fingerprint({
      ...identity,
      artifact: store.treeRef(row.artifact),
      authoredCheck,
    })}`,
  ]
}

/** Shared with adoption execution and cleanup so receipt identity cannot drift by consumer. */
export function adoptionCheckReceiptMatches(
  store: RunnerStore,
  receipt: RunnerCheckReceipt,
  row: AdoptionCheckRow,
  check: AdoptionCheck,
): boolean {
  return (
    receipt.id === check.id &&
    receipt.command === check.command &&
    receipt.cwd === row.workspace &&
    store.sameArtifact(receipt.artifact, row.artifact) &&
    store.sameArtifact(receipt.inputIdentity, row.artifact) &&
    receipt.environmentIdentity === row.environment_identity
  )
}

/** Shared with adoption execution and cleanup for legacy, current and tree-based check identity. */
export function adoptionCheckInputMatches(
  store: RunnerStore,
  adoption: AdoptionRow,
  row: AdoptionCheckRow,
  phase: AdoptionCheckRow["phase"],
  check: AdoptionCheck,
  workspace: string,
  artifact: string,
): boolean {
  try {
    const recordedCheck: unknown = JSON.parse(row.check_json)
    return (
      row.check_id === check.id &&
      row.workspace === workspace &&
      store.sameArtifact(row.artifact, artifact) &&
      sameVerificationCheckIdentity(recordedCheck, check) &&
      adoptionCheckIdentity(store, adoption, row, phase, recordedCheck, check).includes(
        row.input_fingerprint,
      )
    )
  } catch {
    return false
  }
}

function eventReceipts(
  recordedChecks: unknown,
  expectedLength: number,
): Map<string, unknown> | undefined {
  if (!Array.isArray(recordedChecks) || recordedChecks.length !== expectedLength)
    return undefined
  const receipts = new Map<string, unknown>()
  for (const value of recordedChecks) {
    if (!isRecord(value) || typeof value.id !== "string" || receipts.has(value.id))
      return undefined
    receipts.set(value.id, value)
  }
  return receipts
}

function validCheckRow(
  store: RunnerStore,
  adoption: AdoptionRow,
  row: AdoptionCheckRow | undefined,
  phase: AdoptionCheckRow["phase"],
  workspace: string,
  artifact: string,
  check: AdoptionCheck,
): row is AdoptionCheckRow {
  return Boolean(
    row &&
      row.adoption_id === adoption.id &&
      row.phase === phase &&
      row.state === "completed" &&
      row.workspace === workspace &&
      store.sameArtifact(row.artifact, artifact) &&
      row.environment_identity &&
      row.input_fingerprint &&
      adoptionCheckInputMatches(store, adoption, row, phase, check, workspace, artifact),
  )
}

function verifiedCheck(
  store: RunnerStore,
  adoption: AdoptionRow,
  phase: AdoptionCheckRow["phase"],
  check: AdoptionCheck,
  workspace: string,
  artifact: string,
  row: AdoptionCheckRow | undefined,
  recordedReceipt: unknown,
): RunnerCheckReceipt | undefined {
  if (!validCheckRow(store, adoption, row, phase, workspace, artifact, check)) return undefined
  const receipt = receiptFrom(row)
  return receipt &&
    adoptionCheckReceiptMatches(store, receipt, row, check) &&
    checkSucceeded(receipt) &&
    checkResourcesSettled(receipt) &&
    isDeepStrictEqual(recordedReceipt, receipt)
    ? receipt
    : undefined
}

/** Require every authored adoption check to match its durable receipt and acceptance event. */
export function verifiedAdoptionChecks(
  store: RunnerStore,
  adoption: AdoptionRow,
  phase: AdoptionCheckRow["phase"],
  authoredChecks: readonly AdoptionCheck[],
  artifact: string,
  workspace: string | null,
  recordedChecks: unknown,
): RunnerCheckReceipt[] | undefined {
  if (!workspace) return undefined
  const events = eventReceipts(recordedChecks, authoredChecks.length)
  if (!events) return undefined
  const rows = store.adoptionChecks(adoption.id, phase)
  if (rows.length !== authoredChecks.length) return undefined
  const byID = new Map(rows.map((row) => [row.check_id, row]))
  if (byID.size !== rows.length) return undefined

  const receipts: RunnerCheckReceipt[] = []
  for (const check of authoredChecks) {
    const receipt = verifiedCheck(
      store,
      adoption,
      phase,
      check,
      workspace,
      artifact,
      byID.get(check.id),
      events.get(check.id),
    )
    if (!receipt) return undefined
    receipts.push(receipt)
  }
  return receipts
}

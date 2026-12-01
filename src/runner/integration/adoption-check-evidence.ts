import { isDeepStrictEqual } from "node:util"
import { fingerprint } from "../../identity.ts"
import { checkSucceeded } from "../checks.ts"
import { checkResourcesSettled } from "../artifacts.ts"
import type { RunnerCheckReceipt } from "../artifacts.ts"
import { FINGERPRINT_V2_PREFIX } from "../identity-store.ts"
import { sameVerificationCheckIdentity } from "../runtime-helpers.ts"
import type { AdoptionCheckRow, AdoptionRow, RunnerStore } from "../store.ts"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function receiptFrom(row: AdoptionCheckRow): RunnerCheckReceipt | undefined {
  if (!row.receipt) return undefined
  try {
    const value: unknown = JSON.parse(row.receipt)
    if (
      !isRecord(value) ||
      typeof value.id !== "string" ||
      typeof value.command !== "string" ||
      typeof value.cwd !== "string" ||
      typeof value.artifact !== "string" ||
      typeof value.inputIdentity !== "string" ||
      typeof value.environmentIdentity !== "string" ||
      typeof value.timedOut !== "boolean" ||
      (typeof value.exitCode !== "number" && value.exitCode !== null)
    )
      return undefined
    return value as unknown as RunnerCheckReceipt
  } catch {
    return undefined
  }
}

function inputFingerprintMatches(
  store: RunnerStore,
  adoption: AdoptionRow,
  row: AdoptionCheckRow,
  phase: AdoptionCheckRow["phase"],
  authoredCheck: { id: string; command: string },
  recordedCheck: unknown,
): boolean {
  const identity = {
    adoptionID: adoption.id,
    adoptionInputFingerprint: adoption.input_fingerprint,
    phase,
    check: recordedCheck,
    workspace: row.workspace,
    artifact: row.artifact,
    environmentIdentity: row.environment_identity,
  }
  return (
    row.input_fingerprint === fingerprint(identity) ||
    row.input_fingerprint === fingerprint({ ...identity, authoredCheck }) ||
    row.input_fingerprint ===
      `${FINGERPRINT_V2_PREFIX}${fingerprint({
        ...identity,
        artifact: store.treeRef(row.artifact),
        authoredCheck,
      })}`
  )
}

/** Require every authored adoption check to match its durable receipt and acceptance event. */
export function verifiedAdoptionChecks(
  store: RunnerStore,
  adoption: AdoptionRow,
  phase: AdoptionCheckRow["phase"],
  authoredChecks: readonly { id: string; command: string }[],
  artifact: string,
  workspace: string | null,
  recordedChecks: unknown,
): RunnerCheckReceipt[] | undefined {
  if (
    !workspace ||
    !Array.isArray(recordedChecks) ||
    recordedChecks.length !== authoredChecks.length
  )
    return undefined
  const rows = store.adoptionChecks(adoption.id, phase)
  if (rows.length !== authoredChecks.length) return undefined
  const byID = new Map(rows.map((row) => [row.check_id, row]))
  const eventReceipts = new Map<string, unknown>()
  for (const value of recordedChecks) {
    if (!isRecord(value) || typeof value.id !== "string" || eventReceipts.has(value.id))
      return undefined
    eventReceipts.set(value.id, value)
  }
  const receipts: RunnerCheckReceipt[] = []
  for (const check of authoredChecks) {
    const row = byID.get(check.id)
    if (
      !row ||
      row.adoption_id !== adoption.id ||
      row.phase !== phase ||
      row.state !== "completed" ||
      row.workspace !== workspace ||
      !store.sameArtifact(row.artifact, artifact) ||
      !row.environment_identity ||
      !row.input_fingerprint
    )
      return undefined
    let recordedCheck: unknown
    try {
      recordedCheck = JSON.parse(row.check_json)
    } catch {
      return undefined
    }
    if (
      !sameVerificationCheckIdentity(recordedCheck, check) ||
      !inputFingerprintMatches(store, adoption, row, phase, check, recordedCheck)
    )
      return undefined
    const receipt = receiptFrom(row)
    if (
      !receipt ||
      receipt.id !== check.id ||
      receipt.command !== check.command ||
      receipt.cwd !== workspace ||
      !store.sameArtifact(receipt.artifact, artifact) ||
      !store.sameArtifact(receipt.inputIdentity, artifact) ||
      receipt.environmentIdentity !== row.environment_identity ||
      !checkSucceeded(receipt) ||
      !checkResourcesSettled(receipt) ||
      !isDeepStrictEqual(eventReceipts.get(check.id), receipt)
    )
      return undefined
    receipts.push(receipt)
  }
  return receipts
}

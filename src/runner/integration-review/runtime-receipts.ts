import { checkRunProfile } from "../../projects/profile-runtime.ts"
import { activeProfile } from "../../projects/profile-store.ts"
import {
  checkResourcesSettled,
  verificationEnvironmentIdentity,
  type RunnerCheckReceipt,
} from "../artifacts.ts"
import { checkSucceeded } from "../checks.ts"
import { actualCheckResultFromEffect } from "../runtime-helpers.ts"
import type { EffectRow, RunnerStore } from "../store.ts"
import type { IntegrationReviewCheck, IntegrationReviewParticipant } from "./contract.ts"

type Evidence = NonNullable<IntegrationReviewCheck["runtimeReceipt"]>
type ReceiptEffect = Pick<EffectRow, "id" | "kind" | "state" | "receipt" | "task_id" | "attempt_id">

export function attachRuntimeReceipts(
  store: RunnerStore,
  planID: string,
  candidate: string,
  participants: IntegrationReviewParticipant[],
  checks: IntegrationReviewCheck[],
): IntegrationReviewCheck[] {
  if (!checks.length) return checks
  const directory = store.repository.projectDirectory
  const active = activeProfile(store.repository, directory)
  const environment = verificationEnvironmentIdentity(
    active ? checkRunProfile(active).identity : undefined,
  )
  const attempts = new Map(participants.map(({ taskID, attemptID }) => [taskID, attemptID]))
  const latest = new Map<string, { evidence: Evidence; passed: boolean }>()
  const record = (
    taskID: string | null,
    source: Evidence["source"],
    runID: string,
    receipt: RunnerCheckReceipt,
  ) => {
    if (receipt.artifact !== candidate || receipt.environmentIdentity !== environment) return
    for (const check of checks) {
      if (check.command !== receipt.command || (check.taskID && taskID && check.taskID !== taskID))
        continue
      if ((latest.get(check.id)?.evidence.endedAt ?? -1) >= receipt.endedAt) continue
      latest.set(check.id, {
        evidence: {
          source,
          runID,
          checkID: receipt.reusedFrom?.checkID ?? receipt.id,
          startedAt: receipt.startedAt,
          endedAt: receipt.endedAt,
        },
        passed: checkSucceeded(receipt) && checkResourcesSettled(receipt),
      })
    }
  }
  store.read((db) => {
    const effects = db.query<ReceiptEffect & { n: number }, [string, string, number]>(
      `SELECT rowid AS n,id,kind,state,receipt,task_id,attempt_id FROM runner_effects
       WHERE plan_id=? AND (kind GLOB 'verify:*' OR kind GLOB 'graph-verify:*')
         AND json_extract(payload,'$.artifact')=? AND rowid>? ORDER BY rowid LIMIT 64`,
    )
    for (let cursor = 0; ;) {
      const page = effects.all(planID, candidate, cursor)
      for (const effect of page) {
        if (effect.state !== "completed") continue
        if (
          effect.task_id &&
          (!effect.attempt_id || attempts.get(effect.task_id) !== effect.attempt_id)
        )
          continue
        const receipt = actualCheckResultFromEffect(effect)
        if (receipt)
          record(effect.task_id, effect.task_id ? "task" : "combined", effect.id, receipt)
      }
      if (page.length < 64) break
      cursor = page[page.length - 1]!.n
    }

    const retained = db.query<
      {
        n: number
        id: string
        task_id: string
        attempt_id: string
        phase: string
        receipt: string
      },
      [string, string, string, number]
    >(
      `SELECT c.rowid AS n,r.id,r.task_id,json_extract(r.payload,'$.attemptID') AS attempt_id,
              c.phase,c.receipt FROM runner_retained_verifications r
       JOIN runner_retained_verification_checks c ON c.operation_id=r.id
       WHERE r.project_directory=? AND r.plan_id=? AND c.artifact=? AND c.rowid>?
         AND r.state IN ('accepted','failed') AND c.state='completed' AND c.receipt IS NOT NULL
       ORDER BY c.rowid LIMIT 64`,
    )
    for (let cursor = 0; ;) {
      const page = retained.all(directory, planID, candidate, cursor)
      for (const row of page) {
        if (attempts.get(row.task_id) === row.attempt_id)
          record(
            row.phase === "task" ? row.task_id : null,
            "retained",
            row.id,
            JSON.parse(row.receipt),
          )
      }
      if (page.length < 64) break
      cursor = page[page.length - 1]!.n
    }
  })

  for (const { taskID, adoptionQualification } of participants) {
    if (!adoptionQualification) continue
    const { adoptionID } = adoptionQualification
    for (const row of store.adoptionChecks(adoptionID)) {
      if (row.artifact === candidate && row.state === "completed" && row.receipt)
        record(
          row.phase === "task" ? taskID : null,
          "adoption",
          adoptionID,
          JSON.parse(row.receipt),
        )
    }
  }
  return checks.map((check) => {
    const match = latest.get(check.id)
    return match?.passed ? { ...check, runtimeReceipt: match.evidence } : check
  })
}

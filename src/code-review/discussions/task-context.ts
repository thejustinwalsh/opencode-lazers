import type { TaskRepository } from "../../storage.ts"
import { redactReviewText, redactReviewValue } from "./privacy.ts"

function parseJSON(value: string | null | undefined): unknown {
  if (!value) return null
  try {
    return JSON.parse(value) as unknown
  } catch {
    return null
  }
}

/** Read the real task intent and bounded schedule context for the native Review tool. */
export function reviewTaskContext(repository: TaskRepository, taskID: string) {
  const task = repository.get(taskID)
  if (!task) throw new Error("Review task is unavailable in this project")
  const execution = repository.read((db) => {
    const table = db
      .query<{ present: number }, []>(
        "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='task_schedule'",
      )
      .get()
    if (!table) return null
    return db
      .query<
        {
          status: string
          execution: string | null
          advice: string | null
          audit_history: string | null
        },
        [string, string]
      >(
        `SELECT status,execution,advice,audit_history FROM task_schedule
         WHERE project_directory=? AND task_id=? AND retired=0`,
      )
      .get(repository.projectDirectory, taskID)
  })
  return {
    taskID,
    reference: repository.referenceFor(taskID) ?? taskID,
    objective: redactReviewText(task.proposal.objective),
    exclusions: task.proposal.exclusions.map(redactReviewText),
    constraints: task.proposal.constraints.map(redactReviewText),
    assumptions: task.proposal.assumptions.map(redactReviewText),
    guidance: task.proposal.guidance ? redactReviewText(task.proposal.guidance) : null,
    sourcePlan: task.proposal.sourcePlan
      ? {
          path: redactReviewText(task.proposal.sourcePlan.path),
          section: task.proposal.sourcePlan.section
            ? redactReviewText(task.proposal.sourcePlan.section)
            : null,
          line: task.proposal.sourcePlan.line ?? null,
        }
      : null,
    context: task.proposal.context.map((item) => ({
      reference: redactReviewText(item.reference),
      revision: item.revision ? redactReviewText(item.revision) : null,
    })),
    requirements: {
      capabilities: task.proposal.requirements.capabilities.map(redactReviewText),
      skills: task.proposal.requirements.skills.map(redactReviewText),
      risk: task.proposal.requirements.risk,
      policyReference: task.proposal.requirements.policyReference
        ? redactReviewText(task.proposal.requirements.policyReference)
        : null,
    },
    acceptance: task.proposal.acceptance.map((item) => ({
      id: item.id,
      assertion: redactReviewText(item.assertion),
      evidence: redactReviewValue(item.evidence),
    })),
    checks: task.proposal.verification.map((check) => ({
      id: check.id,
      command: redactReviewText(check.command),
      timeoutMs: check.timeoutMs ?? null,
      inactivityTimeoutMs: check.inactivityTimeoutMs ?? null,
      hardTimeoutMs: check.hardTimeoutMs ?? null,
    })),
    status: execution?.status ?? task.status,
    execution: redactReviewValue(parseJSON(execution?.execution)),
    findings: redactReviewValue(parseJSON(execution?.advice)),
    auditHistory: redactReviewValue(parseJSON(execution?.audit_history)),
  }
}

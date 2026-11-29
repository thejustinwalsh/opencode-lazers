import type { Database } from "bun:sqlite"
import { nextAdmissionQueueOrder } from "./admissions.ts"
import type { CapacityAdmissionState } from "./admissions.ts"
import { planRootKeyIn } from "./scopes.ts"

export type RunnerQueueCandidate = {
  planID: string
  taskID: string
  attemptNumber: number
}

export type RunnerQueueOptions = {
  attemptID?: string
  requeueAdmitted?: boolean
}

type RunnerOrdering = {
  project_directory: string
  priority: number
  plan_order: number
  task_order: number
}

type ExistingAdmission = { id: string; state: CapacityAdmissionState }

function runnerOrderingIn(
  db: Database,
  candidate: RunnerQueueCandidate,
  projectDirectory: string,
): RunnerOrdering {
  const ordering = db
    .query<RunnerOrdering, [string, string, string]>(
      `SELECT p.project_directory,COALESCE(json_extract(p.body,'$.priority'),0) AS priority,
              p.rowid AS plan_order,n.ordinal AS task_order
       FROM runner_plans p JOIN runner_nodes n ON n.plan_id=p.id
       WHERE p.id=? AND n.task_id=? AND p.project_directory=?`,
    )
    .get(candidate.planID, candidate.taskID, projectDirectory)
  if (!ordering) throw new Error("Runner candidate is no longer available for admission")
  return ordering
}

function existingAdmission(db: Database, requestKey: string) {
  return db
    .query<ExistingAdmission, [string]>(
      "SELECT id,state FROM delegated_agent_admissions WHERE request_key=?",
    )
    .get(requestKey)
}

function refreshQueuedAdmission(
  db: Database,
  existing: ExistingAdmission,
  input: {
    projectKey: string
    ordering: RunnerOrdering
    attemptID?: string
    rootKey: string
    now: () => number
  },
) {
  db.query(
    `UPDATE delegated_agent_admissions
     SET project_key=?,project_directory=?,attempt_id=COALESCE(?,attempt_id),updated_at=?,root_key=?
     WHERE id=? AND state='queued'`,
  ).run(
    input.projectKey,
    input.ordering.project_directory,
    input.attemptID ?? null,
    input.now(),
    input.rootKey,
    existing.id,
  )
  return existing.id
}

function refreshAdmittedAdmission(
  db: Database,
  existing: ExistingAdmission,
  input: { projectKey: string; ordering: RunnerOrdering; rootKey: string; now: () => number },
) {
  db.query(
    `UPDATE delegated_agent_admissions
     SET project_key=?,project_directory=?,root_key=?,updated_at=? WHERE id=? AND state='admitted'`,
  ).run(input.projectKey, input.ordering.project_directory, input.rootKey, input.now(), existing.id)
  return existing.id
}

function requeueExistingAdmission(
  db: Database,
  existing: ExistingAdmission,
  input: {
    projectKey: string
    candidate: RunnerQueueCandidate
    ordering: RunnerOrdering
    attemptID: string | null
    rootKey: string
    now: number
  },
) {
  db.query(
    `UPDATE delegated_agent_admissions
     SET project_key=?,project_directory=?,state=lz_runner_transition('capacity',state,'queued'),
         priority=?,plan_order=?,task_order=?,queue_order=?,plan_id=?,task_id=?,attempt_number=?,
         attempt_id=?,root_key=?,process_id=NULL,created_at=?,updated_at=?
     WHERE id=?`,
  ).run(
    input.projectKey,
    input.ordering.project_directory,
    input.ordering.priority,
    input.ordering.plan_order,
    input.ordering.task_order,
    nextAdmissionQueueOrder(db),
    input.candidate.planID,
    input.candidate.taskID,
    input.candidate.attemptNumber,
    input.attemptID,
    input.rootKey,
    input.now,
    input.now,
    existing.id,
  )
  return existing.id
}

function insertAdmission(
  db: Database,
  id: string,
  requestKey: string,
  input: {
    projectKey: string
    candidate: RunnerQueueCandidate
    ordering: RunnerOrdering
    attemptID: string | null
    rootKey: string
    now: number
  },
) {
  db.query(
    `INSERT INTO delegated_agent_admissions
     (id,project_key,project_directory,request_key,kind,state,agent,priority,plan_order,
      task_order,queue_order,plan_id,task_id,attempt_number,attempt_id,root_key,created_at,updated_at)
     VALUES(?,?,?,?,'runner','queued','lazers-implementor',?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    input.projectKey,
    input.ordering.project_directory,
    requestKey,
    input.ordering.priority,
    input.ordering.plan_order,
    input.ordering.task_order,
    nextAdmissionQueueOrder(db),
    input.candidate.planID,
    input.candidate.taskID,
    input.candidate.attemptNumber,
    input.attemptID,
    input.rootKey,
    input.now,
    input.now,
  )
  return id
}

export function ensureRunnerAdmissionInTransaction(
  db: Database,
  input: {
    candidate: RunnerQueueCandidate
    projectKey: string
    projectDirectory: string
    options: RunnerQueueOptions
    now: () => number
  },
) {
  const { candidate, projectKey, options } = input
  const ordering = runnerOrderingIn(db, candidate, input.projectDirectory)
  const rootKey = planRootKeyIn(db, candidate.planID, ordering.project_directory)
  const requestKey = `runner:${candidate.planID}:${candidate.taskID}:${candidate.attemptNumber}`
  const existing = existingAdmission(db, requestKey)
  const queuedInput = {
    projectKey,
    ordering,
    attemptID: options.attemptID,
    rootKey,
    now: input.now,
  }
  if (existing?.state === "queued") return refreshQueuedAdmission(db, existing, queuedInput)
  if (existing?.state === "admitted" && !options.requeueAdmitted)
    return refreshAdmittedAdmission(db, existing, { ...queuedInput, rootKey })

  const now = input.now()
  const admissionInput = {
    projectKey,
    candidate,
    ordering,
    attemptID: options.attemptID ?? null,
    rootKey,
    now,
  }
  const id = existing?.id ?? crypto.randomUUID()
  return existing
    ? requeueExistingAdmission(db, existing, admissionInput)
    : insertAdmission(db, id, requestKey, admissionInput)
}

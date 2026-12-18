import { createHash } from "node:crypto"
import type { Database } from "bun:sqlite"
import { lifecycleMachines } from "./lifecycle-machines.ts"
import { integrationCompletionActorID } from "./completion-transition.ts"
import { prDeliveryMachine } from "./pr-delivery/machine.ts"
import { prReviewMachine, reviewStates } from "./pr-delivery/review-watch.ts"
import { publicationMachine } from "./publication/machine.ts"
import { routedCompletionMachine } from "./routed-completion.ts"
import { stackMergeMachine, stackWatchMachine } from "./stack-watch/machine.ts"

/** Maximum current rows read for each machine domain. History is never exported. */
export const INSPECTION_INSTANCE_LIMIT = 128
export const inspectionTables = new Set([
  "runner_plans",
  "runner_nodes",
  "runner_attempts",
  "runner_effects",
  "runner_dispatch_controls",
  "runner_architect_contact",
  "runner_architect_sources",
  "lazers_dispatch_pause",
  "runner_task_phases",
  "runner_task_results",
  "runner_integration_reviews",
  "runner_publications",
  "runner_pr_deliveries",
  "runner_pr_review_watches",
  "runner_stack_watches",
  "runner_stack_merge_claims",
  "runner_adoptions",
  "runner_retained_verifications",
  "runner_retained_verification_checks",
  "runner_retained_verification_resources",
  "runner_takeovers",
  "runner_outbox",
  "runner_architect_renewals",
  "lazers_profile_revisions",
  "planning_plannings",
  "planning_runs",
  "gambit_builder_runs",
  "gambit_candidates",
  "code_review_discussion_threads",
  "delegated_agent_admissions",
  "projection_state",
  "lazers_key_backfill",
])

export type InspectionDefinition = { id: string; config: unknown }
export type InspectionInstance = {
  id: string
  machineID: string
  value: string
  context?: Record<string, string | number | boolean | null>
}

const canonicalMachines = [
  ...Object.values(lifecycleMachines),
  routedCompletionMachine,
  prDeliveryMachine,
  prReviewMachine,
  publicationMachine,
  stackWatchMachine,
  stackMergeMachine,
]

function stableProjectID(projectDirectory: string) {
  return createHash("sha256").update(projectDirectory).digest("hex").slice(0, 16)
}

function definition(machine: (typeof canonicalMachines)[number]): InspectionDefinition {
  // Stately expects the executable XState config. The relay serializes this object at its HTTP
  // boundary, while the local inspector uses it directly to reconstruct the logic.
  return { id: machine.id, config: machine.config }
}

export function inspectionDefinitions(): InspectionDefinition[] {
  const seen = new Set<string>()
  return canonicalMachines.flatMap((machine) => {
    if (seen.has(machine.id)) return []
    seen.add(machine.id)
    return [definition(machine)]
  })
}

function tableExists(db: Database, name: string) {
  return (
    db
      .query<{ name: string }, [string]>(
        "SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name=? LIMIT 1",
      )
      .get(name) !== null
  )
}

function tableColumns(db: Database, name: string) {
  if (!tableExists(db, name)) return new Set<string>()
  return new Set(
    db
      .query<{ name: string }, []>(`PRAGMA table_info('${name.replaceAll("'", "''")}')`)
      .all()
      .map((row) => row.name),
  )
}

function push(
  instances: InspectionInstance[],
  counts: Map<string, number>,
  machineID: string,
  id: string,
  value: unknown,
  context?: Record<string, string | number | boolean | null>,
) {
  if ((counts.get(machineID) ?? 0) >= INSPECTION_INSTANCE_LIMIT || typeof value !== "string") return
  counts.set(machineID, (counts.get(machineID) ?? 0) + 1)
  instances.push({ id, machineID, value, ...(context ? { context } : {}) })
}

function reviewState(value: string | null | undefined) {
  if (!value) return undefined
  try {
    const parsed: unknown = JSON.parse(value)
    const state = parsed && typeof parsed === "object" ? Reflect.get(parsed, "state") : undefined
    return typeof state === "string" && reviewStates.includes(state as never) ? state : undefined
  } catch {
    return undefined
  }
}

/** Read a bounded snapshot of current durable actors for one project, never transition history. */
export function readInspectionInstances(
  db: Database,
  projectDirectory: string,
): InspectionInstance[] {
  const instances: InspectionInstance[] = []
  const counts = new Map<string, number>()
  const projectID = stableProjectID(projectDirectory)

  if (tableExists(db, "runner_plans"))
    for (const row of db
      .query<{ id: string; state: string }, [string, number]>(
        "SELECT id,state FROM runner_plans WHERE project_directory=? ORDER BY rowid DESC LIMIT ?",
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(instances, counts, "runner-plan", `plan:${row.id}`, row.state, { planID: row.id })

  if (tableExists(db, "runner_nodes") && tableExists(db, "runner_plans"))
    for (const row of db
      .query<{ taskID: string; planID: string; state: string }, [string, number]>(
        `SELECT n.task_id AS taskID,n.plan_id AS planID,n.state FROM runner_nodes n JOIN runner_plans p ON p.id=n.plan_id
     WHERE p.project_directory=? ORDER BY n.rowid DESC LIMIT ?`,
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(instances, counts, "lazers-task", `task:${row.planID}:${row.taskID}`, row.state, {
        taskID: row.taskID,
        planID: row.planID,
      })

  if (tableExists(db, "runner_attempts"))
    for (const row of db
      .query<
        { id: string; taskID: string; planID: string; state: string; sessionID: string },
        [string, number]
      >(
        `SELECT a.id,a.task_id AS taskID,a.plan_id AS planID,a.state,a.session_id AS sessionID FROM runner_attempts a
     LEFT JOIN runner_plans p ON p.id=a.plan_id WHERE COALESCE(p.project_directory,a.project_directory)=?
     ORDER BY a.rowid DESC LIMIT ?`,
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(instances, counts, "runner-attempt", `attempt:${row.id}`, row.state, {
        attemptID: row.id,
        taskID: row.taskID,
        planID: row.planID,
        sessionID: row.sessionID,
      })

  if (tableExists(db, "runner_effects") && tableExists(db, "runner_plans"))
    for (const row of db
      .query<{ id: string; state: string }, [string, number]>(
        `SELECT e.id,e.state FROM runner_effects e JOIN runner_plans p ON p.id=e.plan_id WHERE p.project_directory=? ORDER BY e.rowid DESC LIMIT ?`,
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(instances, counts, "runner-effect", `effect:${row.id}`, row.state, { effectID: row.id })

  if (tableExists(db, "runner_dispatch_controls") && tableExists(db, "runner_plans"))
    for (const row of db
      .query<{ planID: string; state: string }, [string, number]>(
        `SELECT c.plan_id AS planID,c.state FROM runner_dispatch_controls c JOIN runner_plans p ON p.id=c.plan_id WHERE p.project_directory=? ORDER BY c.rowid DESC LIMIT ?`,
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(instances, counts, "dispatch-control", `dispatch-control:${row.planID}`, row.state, {
        planID: row.planID,
      })

  if (tableExists(db, "runner_architect_contact")) {
    const row = db
      .query<{ state: string }, [string]>(
        "SELECT state FROM runner_architect_contact WHERE project_directory=? LIMIT 1",
      )
      .get(projectDirectory)
    if (row)
      push(instances, counts, "architect-contact", `architect-contact:${projectID}`, row.state, {
        projectID,
      })
  }
  if (tableExists(db, "runner_architect_sources") && tableExists(db, "runner_plans"))
    for (const row of db
      .query<{ sessionID: string; state: string }, [string, number]>(
        `SELECT s.session_id AS sessionID,s.state FROM runner_architect_sources s
         JOIN runner_plans p ON p.id=s.anchor_plan_id WHERE p.project_directory=?
         ORDER BY s.updated_at DESC,s.session_id DESC LIMIT ?`,
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(instances, counts, "architect-source", `architect-source:${row.sessionID}`, row.state, {
        sessionID: row.sessionID,
      })
  if (tableExists(db, "lazers_dispatch_pause")) {
    const row = db
      .query<{ state: string }, [string]>(
        "SELECT state FROM lazers_dispatch_pause WHERE scope=? LIMIT 1",
      )
      .get(projectDirectory)
    if (row)
      push(instances, counts, "dispatch-pause", `dispatch-pause:${projectID}`, row.state, {
        projectID,
      })
  }

  if (tableExists(db, "runner_task_phases"))
    for (const row of db
      .query<
        { taskID: string; phase: string; operationID: string | null; sessionID: string | null },
        [string, number]
      >(
        `SELECT phase.task_id AS taskID,phase.phase,phase.operation_id AS operationID,phase.session_id AS sessionID FROM runner_task_phases phase
     LEFT JOIN runner_plans p ON p.id=phase.plan_id WHERE p.project_directory=? ORDER BY phase.rowid DESC LIMIT ?`,
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(instances, counts, "lazers-task-phase", `task-phase:${row.taskID}`, row.phase, {
        taskID: row.taskID,
        operationID: row.operationID,
        sessionID: row.sessionID,
      })

  const resultColumns = tableColumns(db, "runner_task_results")
  const routed = tableColumns(db, "runner_attempts").has("policy")
    ? "AND json_extract(a.policy,'$.completionFailureLimit') IS NOT NULL"
    : ""
  if (resultColumns.has("route_state") && tableExists(db, "runner_attempts"))
    for (const row of db
      .query<
        {
          attemptID: string
          taskID: string
          inputID: string
          routeState: string
          failures: number | null
          failureLimit: number | null
        },
        [string, number]
      >(
        `SELECT r.attempt_id AS attemptID,a.task_id AS taskID,r.input_id AS inputID,r.route_state AS routeState,r.failure_count AS failures,r.failure_limit AS failureLimit
     FROM runner_task_results r JOIN runner_attempts a ON a.id=r.attempt_id LEFT JOIN runner_plans p ON p.id=a.plan_id
     WHERE COALESCE(p.project_directory,a.project_directory)=? ${routed} ORDER BY r.rowid DESC LIMIT ?`,
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(
        instances,
        counts,
        "lazers-routed-completion",
        `completion:${row.attemptID}:${row.inputID}`,
        row.routeState,
        {
          attemptID: row.attemptID,
          taskID: row.taskID,
          inputID: row.inputID,
          failures: row.failures ?? 0,
          failureLimit: row.failureLimit ?? 5,
        },
      )

  if (
    resultColumns.has("state") &&
    resultColumns.has("assignment_id") &&
    tableExists(db, "runner_attempts")
  )
    for (const row of db
      .query<
        { attemptID: string; taskID: string; inputID: string; assignmentID: string; state: string },
        [string, number]
      >(
        `SELECT r.attempt_id AS attemptID,a.task_id AS taskID,r.input_id AS inputID,r.assignment_id AS assignmentID,r.state
       FROM runner_task_results r JOIN runner_attempts a ON a.id=r.attempt_id LEFT JOIN runner_plans p ON p.id=a.plan_id
       WHERE COALESCE(p.project_directory,a.project_directory)=? ORDER BY r.rowid DESC LIMIT ?`,
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(
        instances,
        counts,
        "lazers-task-completion",
        `task-completion:${row.attemptID}:${row.assignmentID}:${row.inputID}`,
        row.state,
        { attemptID: row.attemptID, taskID: row.taskID, inputID: row.inputID },
      )

  if (tableExists(db, "runner_integration_reviews"))
    for (const row of db
      .query<
        { id: string; state: string; taskID: string | null; sessionID: string | null },
        [string, number]
      >(
        "SELECT id,state,task_id AS taskID,session_id AS sessionID FROM runner_integration_reviews WHERE project_directory=? ORDER BY updated_at DESC,id DESC LIMIT ?",
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(instances, counts, "lazers-integration-review", `integration:${row.id}`, row.state, {
        reviewID: row.id,
        taskID: row.taskID,
        sessionID: row.sessionID,
      })

  if (tableColumns(db, "runner_integration_reviews").has("completion_json"))
    for (const row of db
      .query<
        {
          id: string
          round: number
          state: string
          failures: number | null
          failureLimit: number | null
        },
        [string, number]
      >(
        `SELECT id,round,json_extract(completion_json,'$.routeState') AS state,
        json_extract(completion_json,'$.failureCount') AS failures,json_extract(completion_json,'$.failureLimit') AS failureLimit
       FROM runner_integration_reviews WHERE project_directory=? AND CASE WHEN json_valid(completion_json) THEN json_extract(completion_json,'$.routeState') IS NOT NULL ELSE 0 END
       ORDER BY updated_at DESC,id DESC LIMIT ?`,
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(
        instances,
        counts,
        "lazers-routed-completion",
        integrationCompletionActorID(row.id, row.round),
        row.state,
        { reviewID: row.id, failures: row.failures ?? 0, failureLimit: row.failureLimit ?? 5 },
      )

  if (tableExists(db, "runner_publications"))
    for (const row of db
      .query<{ id: string; state: string; taskID: string }, [string, number]>(
        "SELECT id,state,task_id AS taskID FROM runner_publications WHERE project_directory=? ORDER BY updated_at DESC,id DESC LIMIT ?",
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(instances, counts, "runner-publication", `publication:${row.id}`, row.state, {
        taskID: row.taskID,
      })

  if (tableExists(db, "runner_pr_deliveries"))
    for (const row of db
      .query<{ id: string; state: string; taskID: string }, [string, number]>(
        "SELECT id,state,task_id AS taskID FROM runner_pr_deliveries WHERE project_directory=? ORDER BY updated_at DESC,id DESC LIMIT ?",
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(instances, counts, "runner-pr-delivery", `pr-delivery:${row.id}`, row.state, {
        taskID: row.taskID,
      })

  if (tableExists(db, "runner_pr_review_watches"))
    for (const row of db
      .query<{ targetID: string; snapshot: string }, [string, number]>(
        "SELECT target_id AS targetID,snapshot FROM runner_pr_review_watches WHERE project_directory=? ORDER BY rowid DESC LIMIT ?",
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT)) {
      const state = reviewState(row.snapshot)
      if (state)
        push(instances, counts, "pr-review-watch", `pr-review:${row.targetID}`, state, {
          targetID: row.targetID,
        })
    }

  if (tableExists(db, "runner_stack_watches"))
    for (const row of db
      .query<{ id: string; state: string; taskID: string | null }, [string, number]>(
        "SELECT id,state,task_id AS taskID FROM runner_stack_watches WHERE project_directory=? ORDER BY updated_at DESC,id DESC LIMIT ?",
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(instances, counts, "runner-stack-watch", `stack-watch:${row.id}`, row.state, {
        taskID: row.taskID,
      })

  if (tableExists(db, "runner_stack_merge_claims"))
    for (const row of db
      .query<{ id: string; state: string; targetID: string }, [string, number]>(
        "SELECT repository || ':' || stack_number AS id,state,target_id AS targetID FROM runner_stack_merge_claims WHERE project_directory=? ORDER BY updated_at DESC LIMIT ?",
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(instances, counts, "runner-stack-merge", `stack-merge:${row.id}`, row.state, {
        targetID: row.targetID,
      })

  if (tableExists(db, "runner_adoptions"))
    for (const row of db
      .query<{ id: string; state: string; taskID: string }, [string, number]>(
        `SELECT id,state,task_id AS taskID FROM runner_adoptions WHERE EXISTS (SELECT 1 FROM runner_plans p WHERE p.id=runner_adoptions.plan_id AND p.project_directory=?) ORDER BY updated_at DESC,id DESC LIMIT ?`,
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(instances, counts, "runner-adoption", `adoption:${row.id}`, row.state, {
        taskID: row.taskID,
      })

  if (tableExists(db, "runner_retained_verifications"))
    for (const row of db
      .query<{ id: string; state: string; taskID: string }, [string, number]>(
        "SELECT id,state,task_id AS taskID FROM runner_retained_verifications WHERE project_directory=? ORDER BY rowid DESC LIMIT ?",
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(instances, counts, "runner-retained-verification", `retained:${row.id}`, row.state, {
        taskID: row.taskID,
      })

  if (
    tableExists(db, "runner_retained_verification_checks") &&
    tableExists(db, "runner_retained_verifications")
  )
    for (const row of db
      .query<
        {
          operationID: string
          phase: string
          checkID: string
          state: string
          cleanupState: string
        },
        [string, number]
      >(
        `SELECT c.operation_id AS operationID,c.phase,c.check_id AS checkID,c.state,c.cleanup_state AS cleanupState
         FROM runner_retained_verification_checks c
         JOIN runner_retained_verifications v ON v.id=c.operation_id
         WHERE v.project_directory=? ORDER BY c.created_at DESC LIMIT ?`,
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT)) {
      const key = `${row.operationID}:${row.phase}:${row.checkID}`
      push(instances, counts, "runner-verification-check", `retained-check:${key}`, row.state, {
        operationID: row.operationID,
        phase: row.phase,
        checkID: row.checkID,
      })
      push(
        instances,
        counts,
        "runner-verification-cleanup",
        `retained-cleanup:${key}`,
        row.cleanupState,
        {
          operationID: row.operationID,
          phase: row.phase,
          checkID: row.checkID,
        },
      )
    }

  if (tableExists(db, "runner_retained_verification_resources"))
    for (const row of db
      .query<
        {
          operationID: string
          phase: string
          checkID: string
          resourceName: string
          state: string
        },
        [string, number]
      >(
        `SELECT r.operation_id AS operationID,r.phase,r.check_id AS checkID,r.resource_name AS resourceName,r.state
         FROM runner_retained_verification_resources r
         WHERE r.project_directory=? ORDER BY r.operation_id,r.phase,r.check_id,r.resource_name LIMIT ?`,
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT)) {
      const key = `${row.operationID}:${row.phase}:${row.checkID}:${row.resourceName}`
      push(
        instances,
        counts,
        "runner-verification-resource",
        `retained-resource:${key}`,
        row.state,
        {
          operationID: row.operationID,
          phase: row.phase,
          checkID: row.checkID,
          resourceName: row.resourceName,
        },
      )
    }

  if (tableColumns(db, "runner_retained_verifications").has("payload"))
    for (const row of db
      .query<
        {
          id: string
          taskID: string
          taskState: string | null
          combinedState: string | null
          cleanupState: string | null
        },
        [string, number]
      >(
        `SELECT id,task_id AS taskID,json_extract(payload,'$.taskWorkspaceState') AS taskState,
        json_extract(payload,'$.combinedWorkspaceState') AS combinedState,json_extract(payload,'$.cleanupState') AS cleanupState
       FROM runner_retained_verifications WHERE project_directory=? AND json_valid(payload) ORDER BY rowid DESC LIMIT ?`,
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT)) {
      push(
        instances,
        counts,
        "runner-verification-workspace",
        `retained-workspace:${row.id}:task`,
        row.taskState,
        { operationID: row.id, taskID: row.taskID, phase: "task" },
      )
      push(
        instances,
        counts,
        "runner-verification-workspace",
        `retained-workspace:${row.id}:combined`,
        row.combinedState,
        { operationID: row.id, taskID: row.taskID, phase: "combined" },
      )
      push(
        instances,
        counts,
        "runner-verification-cleanup",
        `retained-cleanup:${row.id}`,
        row.cleanupState,
        { operationID: row.id, taskID: row.taskID },
      )
    }

  if (tableExists(db, "runner_takeovers"))
    for (const row of db
      .query<{ id: string; state: string; taskID: string }, [string, number]>(
        "SELECT id,state,task_id AS taskID FROM runner_takeovers WHERE project_directory=? ORDER BY updated_at DESC,id DESC LIMIT ?",
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(instances, counts, "runner-takeover", `takeover:${row.id}`, row.state, {
        taskID: row.taskID,
      })

  if (tableExists(db, "runner_outbox") && tableExists(db, "runner_plans"))
    for (const row of db
      .query<{ id: string; state: string }, [string, number]>(
        "SELECT o.id,o.state FROM runner_outbox o JOIN runner_plans p ON p.id=o.plan_id WHERE p.project_directory=? ORDER BY o.rowid DESC LIMIT ?",
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(instances, counts, "runner-outbox", `outbox:${row.id}`, row.state, { outboxID: row.id })

  if (tableExists(db, "runner_architect_renewals"))
    for (const row of db
      .query<{ id: string; state: string }, [string, number]>(
        "SELECT r.id,r.state FROM runner_architect_renewals r JOIN runner_plans p ON p.id=r.anchor_plan_id WHERE p.project_directory=? ORDER BY r.started_at DESC,r.id DESC LIMIT ?",
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(instances, counts, "runner-architect-renewal", `renewal:${row.id}`, row.state, {
        renewalID: row.id,
      })

  if (tableExists(db, "lazers_profile_revisions") && tableExists(db, "lazers_project_paths"))
    for (const row of db
      .query<{ id: number; state: string }, [string, number]>(
        "SELECT r.id,r.state FROM lazers_profile_revisions r JOIN lazers_project_paths p ON p.key=r.project_key WHERE p.path=? ORDER BY r.revision DESC,r.id DESC LIMIT ?",
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(instances, counts, "project-profile-revision", `profile:${row.id}`, row.state, {
        revisionID: row.id,
      })

  if (tableExists(db, "planning_plannings"))
    for (const row of db
      .query<{ id: string; state: string }, [string, number]>(
        "SELECT id,state FROM planning_plannings WHERE project_directory=? ORDER BY updated_at DESC,id DESC LIMIT ?",
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(instances, counts, "lazers-planning", `planning:${row.id}`, row.state, {
        planningID: row.id,
      })

  if (
    tableExists(db, "planning_runs") &&
    tableExists(db, "planning_reviews") &&
    tableExists(db, "planning_plannings")
  )
    for (const row of db
      .query<{ id: string; state: string; planningID: string }, [string, number]>(
        `SELECT run.id,run.state,planning.id AS planningID FROM planning_runs run
         JOIN planning_reviews review ON review.id=run.review_id
         JOIN planning_plannings planning ON planning.id=review.planning_id
         WHERE planning.project_directory=? ORDER BY run.started_at DESC,run.id DESC LIMIT ?`,
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(instances, counts, "lazers-planning-run", `planning-run:${row.id}`, row.state, {
        runID: row.id,
        planningID: row.planningID,
      })

  if (tableExists(db, "gambit_builder_runs") && tableExists(db, "lazers_project_paths"))
    for (const row of db
      .query<{ id: string; state: string }, [string, number]>(
        `SELECT run.id,run.state FROM gambit_builder_runs run
         JOIN lazers_project_paths project ON project.key=run.project_key
         WHERE project.path=? ORDER BY run.updated_at DESC,run.id DESC LIMIT ?`,
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(instances, counts, "lazers-gambit-run", `gambit-run:${row.id}`, row.state, {
        runID: row.id,
      })

  if (tableExists(db, "gambit_candidates") && tableExists(db, "lazers_project_paths"))
    for (const row of db
      .query<{ id: string; state: string; runID: string }, [string, number]>(
        `SELECT candidate.id,candidate.state,candidate.run_id AS runID FROM gambit_candidates candidate
         JOIN lazers_project_paths project ON project.key=candidate.project_key
         WHERE project.path=? ORDER BY candidate.created_at DESC,candidate.id DESC LIMIT ?`,
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(instances, counts, "lazers-gambit-revision", `gambit-revision:${row.id}`, row.state, {
        candidateID: row.id,
        runID: row.runID,
      })

  if (tableExists(db, "code_review_discussion_threads"))
    for (const row of db
      .query<{ threadID: string; state: string; taskID: string }, [string, number]>(
        "SELECT thread_id AS threadID,state,task_id AS taskID FROM code_review_discussion_threads WHERE project_directory=? ORDER BY updated_at DESC,thread_id DESC LIMIT ?",
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(
        instances,
        counts,
        "lazers-code-review-discussion",
        `discussion:${row.threadID}`,
        row.state,
        {
          threadID: row.threadID,
          taskID: row.taskID,
        },
      )

  if (tableExists(db, "delegated_agent_admissions"))
    for (const row of db
      .query<
        { id: string; state: string; taskID: string | null; planID: string | null },
        [string, number]
      >(
        "SELECT id,state,task_id AS taskID,plan_id AS planID FROM delegated_agent_admissions WHERE project_directory=? ORDER BY updated_at DESC,id DESC LIMIT ?",
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT))
      push(instances, counts, "runner-agent-admission", `admission:${row.id}`, row.state, {
        admissionID: row.id,
        taskID: row.taskID,
        planID: row.planID,
      })

  if (tableExists(db, "projection_state"))
    for (const row of db
      .query<{ id: number; name: string; scope: string; state: string }, [string, number]>(
        `SELECT id,name,scope,state FROM projection_state WHERE scope IN ('',?)
         ORDER BY updated_at DESC,id DESC LIMIT ?`,
      )
      .all(projectDirectory, INSPECTION_INSTANCE_LIMIT)) {
      const scopeID = row.scope ? stableProjectID(row.scope) : "global"
      push(instances, counts, "lazers-projection", `projection:${row.name}:${scopeID}`, row.state, {
        projection: row.name,
        scope: row.scope ? scopeID : "global",
      })
    }

  if (tableExists(db, "lazers_key_backfill"))
    for (const row of db
      .query<{ tableName: string; state: string }, [number]>(
        "SELECT table_name AS tableName,state FROM lazers_key_backfill ORDER BY table_name LIMIT ?",
      )
      .all(INSPECTION_INSTANCE_LIMIT))
      push(instances, counts, "lazers-identity-keys", `identity-keys:${row.tableName}`, row.state, {
        tableName: row.tableName,
      })

  const unique = new Map<string, InspectionInstance>()
  for (const instance of instances) if (!unique.has(instance.id)) unique.set(instance.id, instance)
  return [...unique.values()]
}

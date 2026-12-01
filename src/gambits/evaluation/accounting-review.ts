import type { Database } from "bun:sqlite"
import { planIs } from "../../runner/identity-read.ts"
import { INTEGRATION_REVIEW_EVENT } from "../../runner/integration-review/schema.ts"
import { ModelPolicy } from "../../runner/schema.ts"
import type { OwnedOperation } from "../../managed-usage/owned-operation.ts"

type Review = {
  id: string
  plan_id: string
  session_id: string
  prompt_id: string
  round: number
  state: string
  shared: number
}

type Round = {
  number: number
  parent: string
  session: string
  input: string
  directory: string | null
  route: OwnedOperation["route"]
}

function roundStarted(detail: Record<string, unknown>): Round | null {
  const { round, architectSessionID, sessionID, promptID, workspace } = detail
  const model = ModelPolicy.safeParse(detail.model).data
  if (
    typeof round !== "number" ||
    typeof architectSessionID !== "string" ||
    typeof sessionID !== "string" ||
    typeof promptID !== "string" ||
    !model
  )
    return null
  return {
    number: round,
    parent: architectSessionID,
    session: sessionID,
    input: promptID,
    directory: typeof workspace === "string" ? workspace : null,
    route: { providerID: model.providerID, modelID: model.id, variant: model.variant ?? null },
  }
}

function recordedRounds(db: Database, review: Review) {
  const events = db
    .query<{ payload: string }, [string, string, string]>(
      `SELECT payload FROM runner_transitions WHERE ${planIs(db, "runner_transitions")} AND event=?
       AND json_extract(payload,'$.reviewID')=?
       AND json_extract(payload,'$.event') IN ('started','resumed','worktree-ready')
     ORDER BY id LIMIT 65`,
    )
    .all(review.plan_id, INTEGRATION_REVIEW_EVENT, review.id)
  if (events.length > 64) return null
  const rounds: Round[] = []
  for (const event of events) {
    const { event: kind, detail } = JSON.parse(event.payload) as {
      event: string
      detail: Record<string, unknown>
    }
    if (kind === "worktree-ready") {
      const round = rounds.at(-1)
      if (!round || typeof detail.workspace !== "string") return null
      round.directory = detail.workspace
    } else {
      const round = roundStarted(detail)
      if (!round || round.number !== rounds.length + 1) return null
      rounds.push(round)
    }
  }
  const last = rounds.at(-1)
  return last?.number === review.round &&
    last.session === review.session_id &&
    last.input === review.prompt_id
    ? rounds
    : null
}

function reviewSessions(review: Review, rounds: Round[]) {
  const owners = new Map<string, { operation: OwnedOperation; parent: string }>()
  for (const round of rounds) {
    if (!round.directory) return null
    let owner = owners.get(round.session)
    if (owner && owner.operation.directory !== round.directory) return null
    if (!owner) {
      owner = {
        parent: round.parent,
        operation: {
          id: `integration-review:${review.id}:${round.session}`,
          sessionID: round.session,
          inputID: round.input,
          directory: round.directory,
          // The round owns the intent; readOwnedOperation also requires the
          // exact native input stamped after the creation-bound host check.
          creationConfirmed: true,
          settled: !["running", "staged"].includes(review.state),
          route: null,
          integrationReview: { id: review.id, inputs: [] },
        },
      }
      owners.set(round.session, owner)
    }
    owner.operation.integrationReview!.inputs.push({ id: round.input, route: round.route })
  }
  return [...owners.values()]
}

export function ownedTaskReviews(db: Database, taskID: string, project: string) {
  const rows = db
    .query<Review, [string, string]>(
      `SELECT r.id,r.plan_id,r.session_id,r.prompt_id,r.round,r.state,
       json_array_length(r.task_ids_json)<>1 AS shared
     FROM runner_nodes n JOIN runner_integration_reviews r ON r.plan_id=n.plan_id
     WHERE n.task_id=?1 AND r.project_directory=?2 AND r.session_id IS NOT NULL
       AND EXISTS(SELECT 1 FROM json_each(r.task_ids_json) WHERE value=?1)
     ORDER BY r.rowid LIMIT 17`,
    )
    .all(taskID, project)
  const sessions: NonNullable<ReturnType<typeof reviewSessions>> = []
  let missing = rows.length > 16
  for (const review of rows.slice(0, 16)) {
    const rounds = review.shared ? null : recordedRounds(db, review)
    const owners = rounds && reviewSessions(review, rounds)
    if (!owners || sessions.length + owners.length > 32) missing = true
    else sessions.push(...owners)
  }
  return { sessions, missing }
}

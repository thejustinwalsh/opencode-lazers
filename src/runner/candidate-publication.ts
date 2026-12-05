import { gitAsync, type commitArtifact } from "./artifacts.ts"
import type { RuntimeCore } from "./runtime-core.ts"
import type { AttemptRow } from "./store.ts"
import { planIs } from "./identity-read.ts"
import { checkingInput } from "./task-completion.ts"
import { readCommitHandoff } from "./commit-handoff-store.ts"

type Candidate = Awaited<ReturnType<typeof commitArtifact>>
type Publication = {
  attemptID: string
  messageID: string
  inputID?: string
  handoffID?: string
  /** The checkout whose candidate was captured; commit-bound routes use a private checkout. */
  workspace?: string
  repairID?: string
  previousHead: string
  candidate: Candidate
  round: number
}

/** The existing transition journal also covers the Git/SQLite publication boundary. */
function latestPublication(core: RuntimeCore, attempt: AttemptRow, repairID?: string) {
  const event = core.store.activityEvents(attempt.plan_id, attempt.task_id, {
    events: ["CANDIDATE_CAPTURED", "SUBMISSION_CHECKS_STARTED"],
    payload: { attemptID: attempt.id, messageID: attempt.message_id },
    newest: true,
    limit: 1,
  })[0]
  if (event?.event !== "CANDIDATE_CAPTURED") return undefined
  const publication = JSON.parse(event.payload) as Publication
  if (publication.repairID !== repairID) return undefined
  if (JSON.parse(attempt.policy).commitHandoff === true) {
    const current = core.store.read((db) => {
      const inputID = checkingInput(db, attempt) ?? attempt.message_id
      const handoff = readCommitHandoff(db, {
        attemptID: attempt.id,
        assignmentID: attempt.message_id,
        inputID,
      })
      return { inputID, handoffID: handoff?.handoffID }
    })
    if (publication.inputID !== current.inputID || publication.handoffID !== current.handoffID)
      return undefined
  }
  return { event, publication }
}

function reconciledAfter(core: RuntimeCore, attempt: AttemptRow, id: number) {
  return core.store.read((db) =>
    Boolean(
      db
        .query<{ id: number }, [string, number]>(
          `SELECT id FROM runner_transitions WHERE ${planIs(db, "runner_transitions")}
       AND task_id IS NULL AND event='RECONCILE_REQUESTED' AND id>? LIMIT 1`,
        )
        .get(attempt.plan_id, id),
    ),
  )
}

export function candidateConvergenceBlocked(
  core: RuntimeCore,
  attempt: AttemptRow,
  repairID?: string,
) {
  const latest = latestPublication(core, attempt, repairID)
  return Boolean(
    latest && latest.publication.round >= 2 && !reconciledAfter(core, attempt, latest.event.id),
  )
}

export function recordCandidateArtifact(
  core: RuntimeCore,
  attempt: AttemptRow,
  commit: string,
  fence: number,
) {
  core.store.fenced(core.owner, fence, (db) => {
    db.query("UPDATE runner_attempts SET artifact=? WHERE id=?").run(commit, attempt.id)
    db.query("UPDATE runner_nodes SET artifact=? WHERE plan_id=? AND task_id=?").run(
      commit,
      attempt.plan_id,
      attempt.task_id,
    )
  })
}

async function finishPublication(
  core: RuntimeCore,
  attempt: AttemptRow,
  publication: Publication,
  fence: number,
) {
  const workspace = publication.workspace ?? attempt.workspace
  const head = await gitAsync(workspace, ["rev-parse", "HEAD"])
  // A concurrent author is never reset. Their newer work is captured after this candidate's checks.
  if (head === publication.previousHead && head !== publication.candidate.commit)
    await gitAsync(workspace, ["update-ref", "HEAD", publication.candidate.commit, head])
  recordCandidateArtifact(core, attempt, publication.candidate.commit, fence)
}

/** Finish an interrupted publication before selecting another candidate or running a check. */
export async function recoverCandidatePublication(
  core: RuntimeCore,
  attempt: AttemptRow,
  fence: number,
  repairID?: string,
  workspace = attempt.workspace,
) {
  const latest = latestPublication(core, attempt, repairID)
  if (!latest || latest.publication.candidate.commit === attempt.artifact) return false
  if (latest.publication.workspace && latest.publication.workspace !== workspace) return false
  await finishPublication(core, attempt, latest.publication, fence)
  return true
}

/** Persist the commit identity before updating Git; restart reuses it, never recomputes it. */
export async function publishCandidate(
  core: RuntimeCore,
  attempt: AttemptRow,
  candidate: Candidate,
  previousHead: string,
  fence: number,
  automatic: boolean,
  repairID?: string,
  workspace = attempt.workspace,
) {
  const previous = latestPublication(core, attempt, repairID)
  const priorRound =
    previous && !reconciledAfter(core, attempt, previous.event.id) ? previous.publication.round : 0
  const round = priorRound + Number(automatic)
  const publication: Publication = {
    attemptID: attempt.id,
    messageID: attempt.message_id,
    workspace,
    ...(JSON.parse(attempt.policy).commitHandoff === true
      ? core.store.read((db) => {
          const inputID = checkingInput(db, attempt) ?? attempt.message_id
          const handoff = readCommitHandoff(db, {
            attemptID: attempt.id,
            assignmentID: attempt.message_id,
            inputID,
          })
          return { inputID, handoffID: handoff?.handoffID }
        })
      : {}),
    ...(repairID ? { repairID } : {}),
    previousHead,
    candidate,
    round,
  }
  core.store.fenced(core.owner, fence, () =>
    core.store.record(attempt.plan_id, attempt.task_id, "CANDIDATE_CAPTURED", publication),
  )
  await finishPublication(core, attempt, publication, fence)
}

export function convergenceReason(attempt: AttemptRow) {
  return `Verification candidate changed repeatedly and did not converge; preserved ${attempt.artifact ?? "the workspace"} including unchecked output. Correct the generating check, then reconcile to check the retained candidate; no worker restart is needed.`
}

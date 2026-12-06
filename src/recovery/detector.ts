import type { Database } from "bun:sqlite"
import type { AttemptRow, RunnerStore } from "../runner/store.ts"
import { attemptIs, planIs } from "../runner/identity-read.ts"
import { RecoveryConcernInput, type RecoveryConcernRecord } from "./handoff/schema.ts"
import type { HandoffStore } from "./handoff/store.ts"
import { checkConcernID, concernIDFor, healthConcernID } from "./concern-id.ts"
import { readCheckLedger, type CheckEpisode } from "./check-ledger.ts"
import { correctionOutcome, isCorrection, readCheckpoints } from "./corrections.ts"
import { PROJECT_RECONCILIATION_INTERVAL_MS } from "../runner/scheduler-coordinator.ts"
import {
  canStruggle,
  durationLabel,
  readTrajectoryFacts,
  readTrajectoryTail,
  readWorkerTime,
  tokenLabel,
  type TrajectoryFacts,
  type TrajectoryTail,
} from "./trajectory-facts.ts"

export { concernIDFor }
export type { TrajectoryTail }

/**
 * The producer of recovery concerns. Deterministic rules read the recorded trajectory of each
 * running task (runner transitions, attempts and the progress journal) and record a concern
 * through the handoff store, where versions, dispositions and Architect follow-ups already
 * live. The detector never pauses, cancels or steers a worker; the Architect decides. It keeps
 * no memory of its own: concern ids are derived from the attempt and rule, and every decision
 * to record or skip reads the stored versions, so ticks and reloads agree.
 *
 * Thresholds prefer lack of progress and repeated cycles over size. Replayed over the 173
 * accepted, 25 failed or cancelled and 3 live tasks of the production database (Nov 2026) with
 * `bun scripts/replay-concerns.ts`: the full rule set flags 9 of 173 accepted tasks (5.2%), of
 * which 8 had churn on record (three or more verification rounds or a reopen after acceptance).
 * The previous raw-size thresholds (3 verification rounds, 75M tokens, 4h, 3 repairs) flagged
 * 32 of 175 (18%). Each constant carries its own replay count.
 */
export const DETECTOR_THRESHOLDS = {
  /**
   * A verification round that failed after this many tokens. The next repair costs about as
   * much again. Alone it flags 6 of 173 accepted tasks (3.5%) and, on LZ-200, fires at 51M
   * tokens after 1.9h, where the old rules fired at 87M.
   */
  verifyFailureTokens: 50_000_000,
  /** Repairs and resumes at or past this count, with `repairCycleTokens` spent: 5 of 173, all of them also caught above. */
  repairCycles: 3,
  repairCycleTokens: 60_000_000,
  /** The Architect reopened the task after accepting it this many times. 2 of 173 (1.2%). */
  reopenedAfterAccept: 3,
  /** Tokens since the last file change. Healthy tasks peak at 10.9M, so this flags 0 of 173. */
  tokensWithoutFileChange: 12_000_000,
  /** Raw size as a backstop only. 1 of 173 (0.6%); 75M flagged 8 and 100M flagged 5. */
  tokens: 150_000_000,
  /** Worker time. Healthy tasks reach 23.8h at most; 0 of 173, and it catches a worker left open for days. */
  attemptMs: 36 * 3_600_000,
  /** Interrupted workers. Healthy tasks peak at 2; 3 flags 0 of 173. */
  interruptions: 3,
  /** The same hold family. No accepted task was held for one reason three times; the look-back is empty. */
  sameHoldFamily: 3,
  /** Consecutive failed tool calls at the end of an attempt. 1 of 173 reaches 6. */
  trailingToolFailures: 6,
  /**
   * The same command failed this many times with no pass between. The longest such run in the 34
   * accepted sessions that still hold host results: 31 stay at 5 or fewer, 3 reach 7 or 8 (9%).
   * It asks for an account and an assessment; red runs while a test is written are ordinary.
   */
  checkFailures: 6,
  /** Tool calls since the last edit or patch. The longest healthy stretch is 150; 0 of 173. */
  callsWithoutFileChange: 200,
  /** Distinct files edited outside the write scope; 1 or 2 are routine scope amendments (16 of 173), 3 flags 1. */
  outOfScopePaths: 3,
} as const

export type DetectorThresholds = { readonly [K in keyof typeof DETECTOR_THRESHOLDS]: number }

/** The user's first look at a task: worker time, once per task, whether or not a rule matched. */
export const HEALTH_CHECK_MS = 60 * 60_000
export const HEALTH_CHECK_RULE = "health-check"
const HEALTH_CHECK_EVENT = "WORKER_HEALTH_CHECK"

/** A condition is prose only an Architect can judge: it returns on the scheduler's cadence. */
const CONDITION_REASSESS_MS = PROJECT_RECONCILIATION_INTERVAL_MS

const WORKER_CONCERN_EVENT = "WORKER_CONCERN_RAISED"
export const DETECTOR_ACTOR = {
  sessionID: "lazers-runtime",
  agent: "lazers-runtime",
  role: "runtime",
} as const

export type RuleID =
  | "verify-rounds-repeated"
  | "repair-cycles-repeated"
  | "reopened-after-accept"
  | "spend-without-file-change"
  | "token-spend-high"
  | "worker-time-long"
  | "interruptions-repeated"
  | "hold-family-repeated"
  | "out-of-scope-write"
  | "tool-failures-repeated"
  | "no-file-changes"
  | "spend-ceiling"
  | "check-recurring"
  | typeof HEALTH_CHECK_RULE

/**
 * What the Architect is advised to do, from the `lz-plan-command` and recovery tool vocabulary:
 * `assess` is to read the brief, name the cause and choose; `acknowledge` lets the worker continue (`lz-disposition-recovery-concern`), `steer` checks in
 * with it (`lz-checkpoint-recovery-worker`), `takeover` stops it and finishes in its workspace
 * (`lz-request-handoff`, then `lz-plan-command takeover-submit`), `cancel` ends the task.
 */
export type ConcernAction = "assess" | "acknowledge" | "steer" | "takeover" | "cancel"

export type RecoveryFinding = {
  ruleID: RuleID
  reason: string
  /** The rule's measure in its natural unit; materially larger than before is new evidence. */
  magnitude: number
  action: ConcernAction
  /** One sentence naming the exact tool call that follows from the evidence. */
  because: string
  evidence: {
    kind: RecoveryConcernRecord["evidence"][number]["kind"]
    reference: string
    note: string
  }[]
}

export type RuleOptions = {
  thresholds?: DetectorThresholds
  /** Owner-set ceiling on a task's total tokens; off when undefined. */
  spendCeilingTokens?: number
}

/** The shared close of an assessment: the Architect names the cause before choosing. */
const ASSESS =
  "read lz-inspect-recovery, name the cause (environment, unclear spec, wrong approach, capability), then continue, send a different correction, lz-request-handoff and finish it, or split it."

const million = (tokens: number) => Math.floor(tokens / 1_000_000)

/** Pure: facts and tail in, findings out. */
export function evaluateRules(
  facts: TrajectoryFacts,
  tail: TrajectoryTail,
  where: string,
  options: RuleOptions = {},
): RecoveryFinding[] {
  const t = options.thresholds ?? DETECTOR_THRESHOLDS
  const found: RecoveryFinding[] = []
  const add = (
    ruleID: RuleID,
    reason: string,
    magnitude: number,
    action: ConcernAction,
    because: string,
    note: string,
  ) =>
    found.push({
      ruleID,
      reason,
      magnitude,
      action,
      because,
      evidence: [{ kind: "trajectory", reference: where, note }],
    })
  if (facts.verifyFailures >= 1 && facts.tokens >= t.verifyFailureTokens)
    add(
      "verify-rounds-repeated",
      `verification failed ${facts.verifyFailures} time(s) in ${facts.verifyRounds} round(s) after ${tokenLabel(facts.tokens)} tokens`,
      million(facts.tokens),
      "steer",
      "Review the diff, failed check, and prior repairs. Send one complete correction with lz-checkpoint-recovery-worker and name the check that will assess it.",
      "VERIFY and REPAIR transitions of this task; attempt token counts, summed",
    )
  if (facts.repairsAndResumes >= t.repairCycles && facts.tokens >= t.repairCycleTokens)
    add(
      "repair-cycles-repeated",
      `${facts.repairsAndResumes} repairs and resumes after ${tokenLabel(facts.tokens)} tokens`,
      facts.repairsAndResumes,
      "assess",
      `Repair cycles repeat; ${ASSESS}`,
      "REPAIR, RESUME, RETAINED_REPAIR and RETRY_REQUESTED transitions",
    )
  if (facts.reopenedAfterAccept >= t.reopenedAfterAccept)
    add(
      "reopened-after-accept",
      `reopened ${facts.reopenedAfterAccept} times after acceptance`,
      facts.reopenedAfterAccept,
      "assess",
      `The accepted result keeps coming back; ${ASSESS}`,
      "RETAINED_REPAIR transitions from accepted",
    )
  if (tail.tokensWithoutFileChange >= t.tokensWithoutFileChange)
    add(
      "spend-without-file-change",
      `${tokenLabel(tail.tokensWithoutFileChange)} tokens since the last observed edit/patch`,
      million(tail.tokensWithoutFileChange),
      "steer",
      "Research and shell edits look the same to this counter; lz-checkpoint-recovery-worker for progress and remaining work.",
      "step token counts since the last edit or patch call in the progress journal",
    )
  if (facts.tokens >= t.tokens)
    add(
      "token-spend-high",
      `${tokenLabel(facts.tokens)} tokens across ${facts.attempts} attempt(s)`,
      million(facts.tokens),
      "steer",
      "Token use alone is not failure; lz-checkpoint-recovery-worker for progress and remaining work.",
      "attempt token counts, summed",
    )
  if (facts.attemptMs >= t.attemptMs)
    add(
      "worker-time-long",
      `${durationLabel(facts.attemptMs)} of worker time`,
      Math.floor(facts.attemptMs / 3_600_000),
      "steer",
      "Long-running work needs a progress account, not a failure assumption; lz-checkpoint-recovery-worker.",
      "worker start or resume to stop, summed",
    )
  if (facts.interruptions >= t.interruptions)
    add(
      "interruptions-repeated",
      `${facts.interruptions} interruptions`,
      facts.interruptions,
      "acknowledge",
      "Only interruptions repeated and the work may be fine; lz-disposition-recovery-concern acknowledge, and let it continue.",
      "WORKER_STOPPED transitions with outcome interrupted",
    )
  if (facts.repeatedHold && facts.repeatedHold.count >= t.sameHoldFamily)
    add(
      "hold-family-repeated",
      `held ${facts.repeatedHold.count} times for ${facts.repeatedHold.family}`,
      facts.repeatedHold.count,
      "steer",
      `The same hold (${facts.repeatedHold.family}) keeps recurring; lz-checkpoint-recovery-worker with what the hold requires.`,
      "BLOCKED transitions of one hold family",
    )
  if (tail.protectedWrites.length)
    add(
      "out-of-scope-write",
      `wrote protected paths: ${tail.protectedWrites.slice(0, 6).join(", ")}`,
      tail.protectedWrites.length,
      "steer",
      "The worker wrote a protected path, the one hard scope boundary; lz-checkpoint-recovery-worker to stop it and revert, or take it over with lz-request-handoff.",
      `paths: ${tail.protectedWrites.slice(0, 20).join(", ")}`,
    )
  else if (tail.outOfScope.length >= t.outOfScopePaths)
    add(
      "out-of-scope-write",
      `edited outside the write scope: ${tail.outOfScope.slice(0, 6).join(", ")}`,
      tail.outOfScope.length,
      "steer",
      "The worker diverged from the planned scope; lz-checkpoint-recovery-worker to stop it, and review the paths before accepting (lz-plan-command amend-scope only if the writes were right).",
      `paths: ${tail.outOfScope.slice(0, 20).join(", ")}`,
    )
  if (tail.trailingToolFailures >= t.trailingToolFailures)
    add(
      "tool-failures-repeated",
      `the last ${tail.trailingToolFailures} tool calls all failed`,
      tail.trailingToolFailures,
      "steer",
      "A failing tool call is being repeated; lz-checkpoint-recovery-worker with the error and a different approach.",
      "newest tool calls in the progress journal",
    )
  if (tail.callsWithoutFileChange >= t.callsWithoutFileChange)
    add(
      "no-file-changes",
      `${tail.callsWithoutFileChange} tool calls since the last observed edit/patch`,
      tail.callsWithoutFileChange,
      "steer",
      "Ask for a progress account with lz-checkpoint-recovery-worker; shell edits are not covered by this counter.",
      "newest tool calls in the progress journal",
    )
  if (options.spendCeilingTokens !== undefined && facts.tokens >= options.spendCeilingTokens)
    add(
      "spend-ceiling",
      `${tokenLabel(facts.tokens)} tokens, past the ${tokenLabel(options.spendCeilingTokens)} spend ceiling`,
      million(facts.tokens),
      "takeover",
      "The task is past the spend ceiling you set; lz-request-handoff, then finish it with lz-plan-command takeover-submit.",
      "attempt token counts, summed; workerSpendCeilingTokens option",
    )
  return found
}

/**
 * One failing check: the same command and directory, failing again with no pass between, across
 * every attempt of the task. A shrinking set of failing tests is progress and raises nothing.
 */
export function evaluateChecks(
  episodes: readonly CheckEpisode[],
  taskID: string,
  where: string,
  t: DetectorThresholds = DETECTOR_THRESHOLDS,
): (RecoveryFinding & { concernID: string })[] {
  return episodes
    .filter((e) => e.failedRuns >= t.checkFailures && e.trend !== "improving")
    .map((e) => ({
      concernID: checkConcernID(taskID, e.key),
      ruleID: "check-recurring" as const,
      reason: `${e.failedRuns} failing runs with no pass between of ${checkLabel(e)}`,
      magnitude: e.failedRuns,
      action: "steer" as const,
      because:
        "Compare the failure and the worker's account with the task outcome. Acknowledge progress if the approach is working, or send one complete repair brief with lz-checkpoint-recovery-worker and name this check.",
      evidence: [
        {
          kind: "trajectory" as const,
          reference: where,
          note: `progress ${e.firstFailure?.sequence ?? e.latest.sequence}–${e.latest.sequence} of the same command`,
        },
      ],
    }))
}

/** The command on one line, for a sentence; the exact text stays in the ledger. */
const checkLabel = (episode: Pick<CheckEpisode, "command" | "workdir">) =>
  `\`${episode.command.replace(/\s+/g, " ")}\`${episode.workdir === "." ? "" : ` in ${episode.workdir}`}`

/**
 * Rules over the whole task. Their concern follows the task across attempts, so a repair that
 * starts a new attempt does not raise the same concern again; the tail rules read one attempt
 * and stay per attempt.
 */
const TASK_WIDE_RULES: ReadonlySet<string> = new Set<RuleID>([
  "verify-rounds-repeated",
  "repair-cycles-repeated",
  "reopened-after-accept",
  "token-spend-high",
  "worker-time-long",
  "interruptions-repeated",
  "hold-family-repeated",
  "spend-ceiling",
])

type VersionRow = { version: number; payload: string }
type DispositionRow = { payload: string }
type StoredConcern = {
  source: { attemptID: string }
  ruleID: string
  evidenceBoundary: { throughSequence: number }
  evidence: {
    kind: RecoveryConcernRecord["evidence"][number]["kind"]
    reference: string
    note?: string
  }[]
}
type StoredDisposition = {
  decision: "acknowledge" | "follow-up"
  followUp?: { kind: "at"; dueAt: string } | { kind: "condition"; condition: string }
  createdAt: string
}
/** One running task under evaluation; `attempt` is its latest. */
type EvaluatedTask = {
  owner: string
  fence: number
  planID: string
  taskID: string
  attempt: AttemptRow
  tail: TrajectoryTail
}
/** A finding addressed to one concern as its next version. */
type ConcernVersion = Omit<RecoveryFinding, "ruleID" | "evidence"> & {
  /** The store's idempotency key; by default the concern's next version. */
  requestID?: string
  concernID: string
  sourceAttemptID: string
  version: number
  ruleID: string
  through: number
  evidence: { kind: StoredConcern["evidence"][number]["kind"]; reference: string; note: string }[]
}

/** The stored concern's own bound on its reason. */
const REASON_LENGTH = RecoveryConcernInput.shape.reason.maxLength ?? Infinity

const magnitudeOf = (concern: StoredConcern) =>
  Number(concern.evidence[0]?.note?.match(/magnitude=(\d+)/)?.[1] ?? 0)

export type OpenConcern = {
  concernID: string
  version: number
  planID: string
  taskID: string
  attemptID: string
  ruleID: string
  reason: string
  failingAttemptID?: string
  /** The advice the rule recorded; null for a concern recorded before rules carried advice. */
  advice: { action: ConcernAction; because: string } | null
  boundary: { fromSequence: number; throughSequence: number }
  evidence: { reference: string; note?: string }[]
  recordedAt: string
  recordedBy: "worker" | "architect" | "runtime"
}

const ADVICE_NOTE =
  /; magnitude=\d+; action=(assess|acknowledge|steer|takeover|cancel); because=(.*)$/s

/** The evidence note a finding is recorded with; `magnitude=` and the advice are read back from it. */
function evidenceNote(
  finding: Pick<RecoveryFinding, "magnitude" | "action" | "because">,
  note: string,
): string {
  return `${note}; magnitude=${finding.magnitude}; action=${finding.action}; because=${finding.because}`
}

/**
 * Concerns whose newest version no Architect decision covers yet, for unsettled tasks. A task's
 * first health check is a look, not a concern about it, and is listed only with `healthChecks`;
 * a failing check that has passed since is no longer one.
 */
export function openConcerns(
  db: Database,
  projectDirectory: string,
  filter?: { taskID?: string; healthChecks?: boolean; decided?: boolean },
): OpenConcern[] {
  // The tables belong to the handoff store; a project that never opened it has no concerns.
  const exists = db
    .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recovery_concern_versions'")
    .get()
  if (!exists) return []
  const rows = db
    .query<{ payload: string; node_state: string | null }, string[]>(
      `SELECT v.payload,n.state AS node_state FROM recovery_concern_versions v
         LEFT JOIN runner_nodes n ON n.plan_id=v.plan_id AND n.task_id=v.task_id
        WHERE v.project_directory=? ${filter?.taskID ? "AND v.task_id=?" : ""}
          AND v.version=(SELECT max(version) FROM recovery_concern_versions
                          WHERE project_directory=v.project_directory AND concern_id=v.concern_id)
          ${filter?.decided ? "AND" : "AND NOT"} EXISTS (SELECT 1 FROM recovery_concern_dispositions d
                           WHERE d.project_directory=v.project_directory
                             AND d.concern_id=v.concern_id AND d.version=v.version)`,
    )
    .all(projectDirectory, ...(filter?.taskID ? [filter.taskID] : []))
  const open: OpenConcern[] = []
  const checkStates = new Map<string, Map<string, { passed: boolean; failingAttemptID?: string }>>()
  function checkState(taskID: string, concernID: string) {
    let states = checkStates.get(taskID)
    if (!states) {
      states = new Map()
      for (const episode of readCheckLedger(db, projectDirectory, taskID)) {
        states.set(checkConcernID(taskID, episode.key), {
          passed: Boolean(episode.lastPass && episode.failedRuns === 0),
          failingAttemptID:
            episode.latest.outcome === "failed" ? episode.latest.attemptID : undefined,
        })
      }
      checkStates.set(taskID, states)
    }
    return states.get(concernID)
  }
  for (const row of rows) {
    if (row.node_state !== null && !canStruggle(row.node_state)) continue
    const record = JSON.parse(row.payload) as {
      concernID: string
      version: number
      source: { planID: string; taskID: string; attemptID: string }
      ruleID: string
      reason: string
      evidenceBoundary: { fromSequence: number; throughSequence: number }
      evidence: { reference: string; note?: string }[]
      recordedBy: { role: OpenConcern["recordedBy"] }
      createdAt: string
    }
    if (record.ruleID === HEALTH_CHECK_RULE && record.version === 1 && !filter?.healthChecks)
      continue
    const check =
      record.ruleID === "check-recurring"
        ? checkState(record.source.taskID, record.concernID)
        : undefined
    if (check?.passed) continue
    const advised = ADVICE_NOTE.exec(record.evidence[0]?.note ?? "")
    open.push({
      concernID: record.concernID,
      version: record.version,
      planID: record.source.planID,
      taskID: record.source.taskID,
      attemptID: record.source.attemptID,
      ...(check?.failingAttemptID && { failingAttemptID: check.failingAttemptID }),
      ruleID: record.ruleID,
      reason: record.reason,
      advice: advised ? { action: advised[1] as ConcernAction, because: advised[2]! } : null,
      boundary: record.evidenceBoundary,
      evidence: record.evidence,
      recordedAt: record.createdAt,
      recordedBy: record.recordedBy.role,
    })
  }
  return open
}

/** A takeover attempt is the Architect working on the task, not a worker to watch. */
export function isTakeoverAttempt(policy: string): boolean {
  try {
    const parsed = JSON.parse(policy) as { takeover?: unknown } | null
    return parsed?.takeover !== undefined && parsed.takeover !== null
  } catch {
    return false
  }
}

export type DetectorDeps = {
  store: RunnerStore
  handoff: Pick<HandoffStore, "recordConcern">
  now: () => number
  /** `workerSpendCeilingTokens`: record a takeover concern past this many tokens; off when undefined. */
  spendCeilingTokens?: number | (() => number | undefined)
  /** One task's failure; the others are still evaluated. */
  onError?: (planID: string, taskID: string, error: unknown) => void
}

type Recorded = { concernID: string; ruleID: string; version: number }

export class RecoveryDetector {
  constructor(private readonly deps: DetectorDeps) {}

  /**
   * Evaluate every running task once. Bounded: one pass over the project's running plans, a
   * fixed number of indexed reads per task, and at most `FAILURE_WINDOW` progress rows each.
   * Returns the concerns recorded.
   */
  evaluate(owner: string, fence: number): Recorded[] {
    const { store } = this.deps
    const recorded: Recorded[] = []
    // Ids of the running plans only: a plan body is not read on a timer.
    for (const plan of store.planHeads(["running"])) {
      const attempts = store.attempts(plan.id)
      for (const node of store.nodes(plan.id)) {
        if (!canStruggle(node.state) || store.repository.taskDisposition(node.task_id)) continue
        const own = attempts.filter((a) => a.task_id === node.task_id)
        const attempt = own.at(-1)
        if (!attempt || !["preparing", "running", "verifying"].includes(attempt.state)) continue
        if (isTakeoverAttempt(attempt.policy)) continue
        try {
          recorded.push(...this.evaluateTask(owner, fence, plan.id, attempt, own))
        } catch (error) {
          if (!this.deps.onError) throw error
          this.deps.onError(plan.id, node.task_id, error)
        }
      }
    }
    return recorded
  }

  private evaluateTask(
    owner: string,
    fence: number,
    planID: string,
    attempt: AttemptRow,
    own: AttemptRow[],
  ): Recorded[] {
    const { store } = this.deps
    const taskID = attempt.task_id
    const project = store.repository.projectDirectory
    const recorded: Recorded[] = []
    const scope = store.effectiveScope(taskID)
    const { facts, tail, episodes } = store.read((db) => ({
      // Transitions are stamped with the wall clock, so open intervals end on it too.
      facts: readTrajectoryFacts(db, planID, taskID, Date.now()),
      tail: readTrajectoryTail(db, project, attempt.id, scope),
      episodes: readCheckLedger(db, project, taskID),
    }))
    const where = `attempt ${attempt.id} of task ${taskID} in plan ${planID}`
    const options: RuleOptions = {}
    const ceiling =
      typeof this.deps.spendCeilingTokens === "function"
        ? this.deps.spendCeilingTokens()
        : this.deps.spendCeilingTokens
    if (ceiling !== undefined) options.spendCeilingTokens = ceiling
    const task: EvaluatedTask = { owner, fence, planID, taskID, attempt, tail }
    for (const finding of evaluateRules(facts, tail, where, options))
      recorded.push(...this.record(task, finding))
    // The recurrence says more than the count behind it, so it is recorded first.
    recorded.push(...this.recordRecurrences(task, episodes, where))
    for (const finding of evaluateChecks(episodes, taskID, where))
      recorded.push(...this.record(task, finding))
    recorded.push(...this.recordHealthCheck(task, where))
    // After the rules: a concern a rule just raised again has its news, and is not due twice.
    for (const followUp of this.dueFollowUps(task, own, where))
      recorded.push(...this.append(task, followUp))
    return recorded
  }

  /**
   * One new version per correction that was seen and did not hold: the check it named failed the
   * same way in a run that began afterwards, with a change or a finished turn before it. It does
   * not wait for the measure to double, and the Architect's decision on it stands.
   */
  private recordRecurrences(
    task: EvaluatedTask,
    episodes: readonly CheckEpisode[],
    where: string,
  ): Recorded[] {
    const { store } = this.deps
    const project = store.repository.projectDirectory
    const corrections = store
      .read((db) => readCheckpoints(db, project, task.taskID))
      .filter(isCorrection)
    const recorded: Recorded[] = []
    for (const correction of corrections) {
      const requestID = `detector:recurrence:${correction.command.requestID}`
      const outcome = store.read((db) =>
        db
          .query(
            "SELECT 1 FROM recovery_concern_versions WHERE project_directory=? AND request_id=?",
          )
          .get(project, requestID)
          ? null
          : correctionOutcome(db, project, correction, episodes),
      )
      if (outcome?.state !== "recurred") continue
      const { episode, run, before } = outcome
      const concernID = checkConcernID(task.taskID, episode.key)
      const { latest } = store.read((db) => this.versionsOf(db, concernID))
      const previous = latest ? (JSON.parse(latest.payload) as StoredConcern) : undefined
      recorded.push(
        ...this.append(task, {
          requestID,
          concernID,
          sourceAttemptID: previous?.source.attemptID ?? task.attempt.id,
          version: (latest?.version ?? 0) + 1,
          ruleID: "check-recurring",
          reason: `Failed again after correction ${correction.command.requestID} was seen: ${checkLabel(episode)}`,
          magnitude: episode.failedRuns,
          action: "assess",
          because: `The correction did not hold; ${ASSESS}`,
          evidence: [
            {
              kind: "trajectory",
              reference: where,
              note: `failing run at progress ${run.sequence}${before ? `, the same failure as ${before.sequence} before the correction` : ""}`,
            },
            {
              kind: "message",
              reference: correction.command.messageID,
              note: `correction ${correction.command.requestID}, seen ${new Date(correction.seenAt!).toISOString()}`,
            },
          ],
          through: Math.max(
            run.sequence,
            task.tail.throughSequence,
            previous?.evidenceBoundary.throughSequence ?? 0,
          ),
        }),
      )
    }
    return recorded
  }

  /** The user's look at a task's first hour of worker time. Once per task, whatever its plans. */
  private recordHealthCheck(task: EvaluatedTask, where: string): Recorded[] {
    const { store } = this.deps
    const concernID = healthConcernID(task.taskID)
    const time = store.read((db) =>
      this.versionsOf(db, concernID).latest
        ? null
        : readWorkerTime(db, store.repository.projectDirectory, task.taskID, Date.now()),
    )
    if (!time || time.ms < HEALTH_CHECK_MS) return []
    return this.append(
      task,
      {
        concernID,
        sourceAttemptID: task.attempt.id,
        version: 1,
        ruleID: HEALTH_CHECK_RULE,
        reason: `First health check at ${durationLabel(time.ms)} of worker time`,
        magnitude: Math.floor(time.ms / 60_000),
        action: "acknowledge",
        because:
          "A look, not an alarm: healthy work often runs longer. Let it continue, or choose a follow-up with lz-disposition-recovery-concern.",
        evidence: [
          {
            kind: "trajectory",
            reference: where,
            note: ["worker start or resume to stop, summed over the task", ...time.limits].join(
              "; ",
            ),
          },
        ],
        through: task.tail.throughSequence,
      },
      HEALTH_CHECK_EVENT,
    )
  }

  /**
   * The follow-ups due on this task that no rule raised, each as the next version of the concern
   * it was promised on. A rule over one attempt ends with that attempt; a task-wide rule's concern
   * and one an Architect recorded itself stay with the task across attempts.
   */
  private dueFollowUps(task: EvaluatedTask, attempts: AttemptRow[], where: string) {
    const { store } = this.deps
    const due: ConcernVersion[] = []
    for (const attempt of attempts) {
      let cursor = ""
      while (true) {
        const rows = store.read((db) =>
          db
            .query<
              { concern_id: string; version: number; payload: string; disposition: string },
              [string, string, string]
            >(
              `SELECT v.concern_id,v.version,v.payload,d.payload AS disposition
                 FROM recovery_concern_versions v
                 JOIN recovery_concern_dispositions d
                   ON d.project_directory=v.project_directory AND d.concern_id=v.concern_id
                  AND d.version=v.version
                  AND d.sequence=(SELECT max(l.sequence) FROM recovery_concern_dispositions l
                    WHERE l.project_directory=v.project_directory AND l.concern_id=v.concern_id
                      AND l.version=v.version)
                WHERE v.project_directory=? AND v.attempt_id=? AND v.concern_id>?
                  AND v.version=(SELECT max(n.version) FROM recovery_concern_versions n
                    WHERE n.project_directory=v.project_directory AND n.concern_id=v.concern_id)
                  AND json_extract(d.payload,'$.decision')='follow-up'
                ORDER BY v.concern_id LIMIT 64`,
            )
            .all(store.repository.projectDirectory, attempt.id, cursor),
        )
        for (const row of rows) {
          const prior = JSON.parse(row.payload) as StoredConcern
          const followsTask =
            TASK_WIDE_RULES.has(prior.ruleID) ||
            row.concern_id !== concernIDFor(attempt.id, prior.ruleID)
          if (attempt.id !== task.attempt.id && !followsTask) continue
          const decided = JSON.parse(row.disposition) as StoredDisposition
          const { followUp } = decided
          if (!followUp || !this.followUpDue(task, decided)) continue
          const cited = prior.evidence[0]
          due.push({
            concernID: row.concern_id,
            sourceAttemptID: attempt.id,
            version: row.version + 1,
            ruleID: prior.ruleID,
            reason: `Follow-up due: ${followUp.kind === "at" ? followUp.dueAt : followUp.condition}`,
            magnitude: magnitudeOf(prior),
            action: "steer",
            because:
              "Review the agreed follow-up against the current trajectory; no detector rule raised this concern again.",
            evidence: [
              {
                kind: cited?.kind ?? "trajectory",
                reference: cited?.reference ?? where,
                note: "The agreed follow-up is due; reassess current progress and the recorded condition.",
              },
            ],
            through: Math.max(task.tail.throughSequence, prior.evidenceBoundary.throughSequence),
          })
        }
        if (rows.length < 64) break
        cursor = rows.at(-1)!.concern_id
      }
    }
    return due
  }

  /**
   * A time is due when it passes. A prose condition is the Architect's to judge, on the scheduler's
   * cadence, and only once the task has recorded something since the decision to judge it by.
   */
  private followUpDue(task: EvaluatedTask, decided: StoredDisposition): boolean {
    const now = this.deps.now()
    if (decided.followUp?.kind === "at") return now >= Date.parse(decided.followUp.dueAt)
    const decidedAt = Date.parse(decided.createdAt)
    return now >= decidedAt + CONDITION_REASSESS_MS && this.taskChangedSince(task, decidedAt)
  }

  private taskChangedSince(task: EvaluatedTask, since: number): boolean {
    const { store } = this.deps
    if (task.attempt.started_at > since) return true
    return store.read((db) => {
      const progress = db
        .query<{ at: number }, [string, string]>(
          `SELECT at FROM runner_progress WHERE project_directory=? AND ${attemptIs(db)}
            ORDER BY seq DESC LIMIT 1`,
        )
        .get(store.repository.projectDirectory, task.attempt.id)
      if (progress && progress.at > since) return true
      const transition = db
        .query<{ created_at: number }, [string, string, string, string]>(
          `SELECT created_at FROM runner_transitions
            WHERE ${planIs(db, "runner_transitions")} AND task_id=? AND event NOT IN (?,?)
            ORDER BY id DESC LIMIT 1`,
        )
        .get(task.planID, task.taskID, WORKER_CONCERN_EVENT, HEALTH_CHECK_EVENT)
      return Boolean(transition && transition.created_at > since)
    })
  }

  private record(task: EvaluatedTask, finding: RecoveryFinding & { concernID?: string }) {
    const { store } = this.deps
    const { concernID, latest, disposition } = store.read((db) => {
      const wide = TASK_WIDE_RULES.has(finding.ruleID)
        ? db
            .query<{ concern_id: string }, [string, string, string]>(
              `SELECT concern_id FROM recovery_concern_versions
                WHERE project_directory=? AND task_id=? AND json_extract(payload,'$.ruleID')=?
                ORDER BY created_at DESC, version DESC LIMIT 1`,
            )
            .get(store.repository.projectDirectory, task.taskID, finding.ruleID)
        : null
      const concernID =
        finding.concernID ?? wide?.concern_id ?? concernIDFor(task.attempt.id, finding.ruleID)
      return { concernID, ...this.versionsOf(db, concernID) }
    })
    let through = task.tail.throughSequence
    let reason = finding.reason
    let sourceAttemptID = task.attempt.id
    if (latest) {
      const previous = JSON.parse(latest.payload) as StoredConcern
      // A version is always recorded against the attempt that first raised the concern.
      sourceAttemptID = previous.source.attemptID
      through = Math.max(through, previous.evidenceBoundary.throughSequence)
      const grown = finding.magnitude >= Math.max(2, magnitudeOf(previous) * 2)
      if (!disposition) {
        // Unanswered: said again only when the measure has doubled, in stronger words.
        if (!grown) return []
        reason = `Escalated, still unanswered: now ${finding.reason}`
      } else {
        const decided = JSON.parse(disposition.payload) as StoredDisposition
        if (decided.decision === "follow-up") {
          if (!this.followUpDue(task, decided)) return []
        } else if (!grown) return []
      }
    }
    return this.append(task, {
      ...finding,
      reason,
      through,
      concernID,
      sourceAttemptID,
      version: (latest?.version ?? 0) + 1,
    })
  }

  /** One new version of a concern, and its task transition; nothing when it was recorded before. */
  private append(
    task: EvaluatedTask,
    next: ConcernVersion,
    event: string = WORKER_CONCERN_EVENT,
  ): Recorded[] {
    const { store, handoff } = this.deps
    const { concernID, ruleID, version } = next
    // The condition is the Architect's own text, stored in full on its disposition.
    const reason = next.reason.slice(0, REASON_LENGTH)
    const receipt = handoff.recordConcern(
      {
        requestID: next.requestID ?? `detector:${concernID}:${version}`,
        concernID,
        sourceAttemptID: next.sourceAttemptID,
        ruleID,
        reason,
        evidenceBoundary: { fromSequence: 0, throughSequence: next.through },
        evidence: next.evidence.map((item) => ({
          kind: item.kind,
          reference: item.reference,
          note: evidenceNote(next, item.note),
        })),
      },
      DETECTOR_ACTOR,
    )
    if (receipt.status !== "recorded") return []
    store.fenced(task.owner, task.fence, () =>
      store.record(task.planID, task.taskID, event, {
        concernID,
        ruleID,
        version,
        reason,
      }),
    )
    return [{ concernID, ruleID, version }]
  }

  private versionsOf(db: Database, concernID: string) {
    const row = db
      .query<VersionRow, [string, string]>(
        `SELECT version,payload FROM recovery_concern_versions
          WHERE project_directory=? AND concern_id=? ORDER BY version DESC LIMIT 1`,
      )
      .get(this.deps.store.repository.projectDirectory, concernID)
    const dispositionRow = row
      ? db
          .query<DispositionRow, [string, string, number]>(
            `SELECT payload FROM recovery_concern_dispositions
              WHERE project_directory=? AND concern_id=? AND version=?
              ORDER BY sequence DESC LIMIT 1`,
          )
          .get(this.deps.store.repository.projectDirectory, concernID, row.version)
      : null
    return { latest: row, disposition: dispositionRow }
  }
}

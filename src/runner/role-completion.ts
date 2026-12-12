import { currentAgentID, legacyAgentID } from "../agents/names.ts"
import { isDeepStrictEqual } from "node:util"
import { schemaModules } from "../database-schema.ts"
import type { Database } from "bun:sqlite"
import type { TaskRepository } from "../storage.ts"
import type { CompletionJevJudge, CompletionJevRole } from "./completion-jev.ts"
import { SelfEvaluationPacket, selfEvaluationPrompt } from "./completion-packet.ts"
import {
  completionCallReply,
  recordCompletionReply,
  type CompletionInvocation,
} from "./completion-replay.ts"
import {
  advanceRoutedCompletion,
  type RoutedCompletionState,
  type RoutedCompletionEvent,
} from "./routed-completion.ts"
import { submissionReply } from "./task-completion.ts"

type Binding = {
  operationID: string
  sessionID: string
  inputID: string
  role: CompletionJevRole
  failureLimit?: number
}
type RoleRow = {
  sessionID: string
  inputID: string
  role: CompletionJevRole
  routeState: RoutedCompletionState
  failureCount: number
  failureLimit: number
  work: string | null
  packet: string | null
  feedback: string | null
  score: number | null
  reminderCount: number
  version: number
}

const roleCompletionTables = `
  CREATE TABLE IF NOT EXISTS runner_role_completions (
    operationID TEXT PRIMARY KEY, sessionID TEXT NOT NULL, inputID TEXT NOT NULL, role TEXT NOT NULL,
    routeState TEXT NOT NULL, failureCount INTEGER NOT NULL, failureLimit INTEGER NOT NULL,
    reminder_count INTEGER NOT NULL DEFAULT 0,
    work TEXT, packet TEXT, feedback TEXT, score REAL, version INTEGER NOT NULL DEFAULT 0
  );
  CREATE UNIQUE INDEX IF NOT EXISTS runner_role_completion_input ON runner_role_completions(sessionID,inputID);
`

function ensureRoleCompletionColumns(db: Database) {
  db.exec(roleCompletionTables)
  const columns = new Set(
    db
      .query<{ name: string }, []>("PRAGMA table_info(runner_role_completions)")
      .all()
      .map((column) => column.name),
  )
  if (!columns.has("reminder_count"))
    db.exec(
      "ALTER TABLE runner_role_completions ADD COLUMN reminder_count INTEGER NOT NULL DEFAULT 0",
    )
}

export function installRoleCompletions(repository: TaskRepository) {
  const schema = schemaModules["role-completion"]
  repository.installSchema("role-completion", schema.generation, schema.tables, (db) =>
    ensureRoleCompletionColumns(db),
  )
}

export function roleFailureLimit(limits: unknown, agentID: string) {
  if (!limits || typeof limits !== "object") return 5
  const current = currentAgentID(agentID)
  const legacy = legacyAgentID(current)
  const key = Object.hasOwn(limits, agentID)
    ? agentID
    : Object.hasOwn(limits, current)
      ? current
      : legacy
  if (!key || !Object.hasOwn(limits, key)) return 5
  const limit: unknown = Reflect.get(limits, key)
  return typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 ? limit : 5
}

/** Call in the transaction admitting a new child. Old runs keep their original end protocol. */
export function openRoleCompletion(db: Database, binding: Binding) {
  ensureRoleCompletionColumns(db)
  db.query(
    `INSERT INTO runner_role_completions(operationID,sessionID,inputID,role,routeState,failureCount,failureLimit)
    VALUES(?,?,?,?,'awaiting_work',0,?) ON CONFLICT(operationID) DO NOTHING`,
  ).run(
    binding.operationID,
    binding.sessionID,
    binding.inputID,
    binding.role,
    binding.failureLimit ?? 5,
  )
}

export function roleCompletionOperation(
  db: Database,
  sessionID: string,
  inputID: string,
  role: CompletionJevRole,
) {
  return db
    .query<{ operationID: string }, [string, string, string]>(
      "SELECT operationID FROM runner_role_completions WHERE sessionID=? AND inputID=? AND role=?",
    )
    .get(sessionID, inputID, role)?.operationID
}

function raw(db: Database, operationID: string) {
  return db
    .query<RoleRow, [string]>(
      "SELECT sessionID,inputID,role,routeState,failureCount,failureLimit,work,packet,feedback,score,reminder_count AS reminderCount,version FROM runner_role_completions WHERE operationID=?",
    )
    .get(operationID)
}

export function readRoleCompletion(db: Database, operationID: string) {
  if (
    !db
      .query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='runner_role_completions'")
      .get()
  )
    return
  const row = raw(db, operationID)
  return row
    ? {
        ...row,
        work: row.work === null ? null : (JSON.parse(row.work) as unknown),
        packet: row.packet === null ? null : SelfEvaluationPacket.parse(JSON.parse(row.packet)),
      }
    : undefined
}

/** Rebind only once the owning native run admits its same-session continuation. */
export function rebindRoleCompletion(
  db: Database,
  operationID: string,
  oldInputID: string,
  newInputID: string,
) {
  const row = raw(db, operationID)
  if (
    !row ||
    row.inputID !== oldInputID ||
    row.routeState === "passed" ||
    row.routeState === "failed" ||
    row.reminderCount >= 1
  )
    return false
  if (row.routeState === "judging") step(row, "JEV_INTERRUPTED")
  return (
    db
      .query(
        "UPDATE runner_role_completions SET inputID=?,routeState=?,reminder_count=reminder_count+1,version=version+1 WHERE operationID=? AND inputID=?",
      )
      .run(newInputID, row.routeState, operationID, oldInputID).changes === 1
  )
}

function step(row: RoleRow, event: RoutedCompletionEvent["type"]) {
  const next = advanceRoutedCompletion(
    {
      route_state: row.routeState,
      failure_count: row.failureCount,
      failure_limit: row.failureLimit,
    },
    { type: event },
  )
  Object.assign(row, next)
}

function reply(row: RoleRow) {
  const response = submissionReply(row.feedback ?? undefined, {
    route_state: row.routeState,
    failure_count: row.failureCount,
    failure_limit: row.failureLimit,
  })
  return row.routeState === "awaiting_packet" && !row.feedback
    ? { ...response, next: selfEvaluationPrompt() }
    : response
}

function save(db: Database, id: string, row: RoleRow) {
  db.query(
    `UPDATE runner_role_completions SET routeState=?,failureCount=?,work=?,packet=?,feedback=?,score=?,version=version+1 WHERE operationID=?`,
  ).run(row.routeState, row.failureCount, row.work, row.packet, row.feedback, row.score, id)
  row.version++
}

type RoleSubmission = {
  repository: Pick<TaskRepository, "atomic">
  key: CompletionInvocation
  sessionID: string
  role: CompletionJevRole
  submission: { work?: unknown; selfEvaluation?: unknown }
  validate: (work: unknown) => { data: unknown } | { error: string }
  judge: CompletionJevJudge
  currentInput?: () => Promise<string | undefined>
  active: (db: Database) => boolean
  signal?: AbortSignal
}

type InFlightSubmission = {
  assistantID: string
  callID: string
  result: ReturnType<typeof applyRoleCompletion>
}
const submissions = new WeakMap<RoleSubmission["repository"], Map<string, InFlightSubmission>>()

/** Native retries can re-enter while Jev is still running. Share the in-flight call. */
export function submitRoleCompletion(input: RoleSubmission) {
  let active = submissions.get(input.repository)
  if (!active) {
    active = new Map()
    submissions.set(input.repository, active)
  }
  const { operationID, inputID, assistantID, callID } = input.key
  const address = JSON.stringify([operationID, input.sessionID, inputID, input.role])
  const existing = active.get(address)
  if (existing) {
    if (existing.assistantID === assistantID && existing.callID === callID) return existing.result
    return Promise.reject(
      new Error(
        "Another completion call is in progress for this native input. Wait for its reply.",
      ),
    )
  }
  const result = applyRoleCompletion(input).finally(() => active.delete(address))
  active.set(address, { assistantID, callID, result })
  return result
}

async function applyRoleCompletion(input: RoleSubmission) {
  const { repository, key, submission } = input
  function bound(db: Database) {
    const row = raw(db, key.operationID)
    if (
      !row ||
      row.sessionID !== input.sessionID ||
      row.inputID !== key.inputID ||
      row.role !== input.role ||
      !input.active(db)
    )
      throw new Error("This completion call is outside its assigned role, session, or input.")
    return row
  }
  const admission = repository.atomic((db) => {
    const row = bound(db)
    const cached = completionCallReply(db, key)
    if (cached) return { reply: cached } as const
    const finish = () => {
      save(db, key.operationID, row)
      return { reply: recordCompletionReply(db, key, reply(row)) } as const
    }
    const admitPacket = (parsed: { data: SelfEvaluationPacket }) => {
      step(row, "SUBMIT_PACKET")
      row.packet = JSON.stringify(parsed.data)
      save(db, key.operationID, row)
      return {
        packet: parsed.data,
        version: row.version,
        score: row.score,
        work: JSON.parse(row.work!),
      } as const
    }
    if (row.routeState === "passed" || row.routeState === "failed")
      return { reply: reply(row) } as const
    // A new native call may arrive after a judge was interrupted. Its version fences late replies.
    if (row.routeState === "judging") step(row, "JEV_INTERRUPTED")
    if (
      submission.work !== undefined &&
      row.routeState === "awaiting_packet" &&
      !isDeepStrictEqual(submission.work, JSON.parse(row.work!))
    ) {
      step(row, "WORK_EDITED")
      row.work = null
      row.packet = null
      row.score = null
    }
    if (row.routeState === "awaiting_work") {
      step(row, "SUBMIT_WORK")
      const checked = input.validate(submission.work)
      if ("error" in checked) {
        row.feedback = checked.error
        step(row, "CHECK_FAILED")
        // The worker followed the instructions when it submitted the packet with its
        // evidence: keep it instead of dropping it. When the work passes, the retained
        // packet goes to the judge without asking for it again. A packet without work
        // carries no evidence and is not retained.
        if (submission.work !== undefined) {
          const retained = SelfEvaluationPacket.safeParse(submission.selfEvaluation)
          if (retained.success) row.packet = JSON.stringify(retained.data)
        }
        return finish()
      }
      row.feedback = null
      row.work = JSON.stringify(checked.data)
      step(row, "CHECK_PASSED")
      // A packet submitted with the work is consumed once the checks pass; an absent or
      // invalid one falls back to a packet retained from an earlier failed call, and only
      // then leaves the checked work stored and asks for the packet again.
      const combined = SelfEvaluationPacket.safeParse(submission.selfEvaluation)
      if (combined.success) return admitPacket(combined)
      const retained = row.packet
        ? SelfEvaluationPacket.safeParse(JSON.parse(row.packet))
        : undefined
      if (retained?.success) return admitPacket(retained)
      return finish()
    }
    const parsed = SelfEvaluationPacket.safeParse(submission.selfEvaluation)
    if (!parsed.success) {
      // The native end tools use this same schema. Invalid arguments have no Jev judgment.
      return {
        reply: recordCompletionReply(db, key, {
          status: "need-self-eval-packet",
          failures: row.failureCount,
          next: selfEvaluationPrompt(),
        }),
      } as const
    }
    return admitPacket(parsed)
  })
  if ("reply" in admission) return admission.reply!
  let event: RoutedCompletionEvent["type"]
  let feedback: string | null
  let score = admission.score
  try {
    const verdict = await input.judge({
      role: input.role,
      packet: admission.packet,
      evidence: admission.work,
      previousScore: score ?? undefined,
      signal: input.signal,
    })
    event = verdict.accepted ? "JEV_ACCEPTED" : "JEV_REQUESTED_REVISION"
    feedback = verdict.feedback ?? null
    score = verdict.score ?? null
  } catch (error) {
    event = "JEV_INTERRUPTED"
    feedback = `Jev could not finish this review. Retry the packet. ${error instanceof Error ? error.message : "Decision service unavailable."}`
  }
  if (input.currentInput && (await input.currentInput()) !== key.inputID) {
    throw new Error("The native input changed while Jev was evaluating this report.")
  }
  return repository.atomic((db) => {
    const row = bound(db)
    const cached = completionCallReply(db, key)
    if (cached) return cached
    if (row.version !== admission.version || row.routeState !== "judging")
      throw new Error("The role submission changed while Jev was evaluating it.")
    step(row, event)
    row.feedback = feedback
    row.score = score
    save(db, key.operationID, row)
    return recordCompletionReply(db, key, reply(row))
  })
}

import { fixture } from "../delivery/fixture.ts"
import {
  ensureTranscriptMetaSchema,
  writeTranscriptPage,
  UNREAD_TRANSCRIPT,
} from "../../../src/transcript-meta/schema.ts"
import { writeHostSession } from "../../../src/host-sessions/state.ts"
import type { TaskRepository } from "../../../src/storage.ts"
import type { CurrentPriceIndex } from "../../../src/models/valuation-schema.ts"
import type { ManagedUsageIndexReader } from "../../../src/models/managed-usage-valuation.ts"
import { reconcileEvaluation } from "../../../src/gambits/evaluation/collect.ts"
import type { AttemptRow } from "../../../src/runner/store.ts"
import { deliveryPage, reserveDelivery } from "../../../src/gambits/delivery/records.ts"
import { fingerprint } from "../../../src/identity.ts"
import { quoteIndex } from "./prices.fixture.ts"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { addOutboxReceipt } from "../../../src/runner/store.ts"
import type { OutcomeOwnership } from "../../../src/runner/inbox.ts"

export function nativeMeasurements(
  repository: TaskRepository,
  sessionID: string,
  inputID: string,
  options: {
    input: number
    duration: number
    builder?: boolean
    shared?: boolean
    missing?: boolean
    auxiliary?: number
    retry?: boolean
    failed?: boolean
    reportChildren?: string[]
    parentID?: string | null
    directory?: string
    outcomeNotice?: OutcomeOwnership
    review?: { id: string; inputs: string[]; wrongInput?: boolean }
  },
) {
  const model = {
    providerID: "exact",
    id: options.builder ? "builder" : "worker",
    ...(options.builder ? {} : { variant: "high" }),
  }
  const start = 1000
  const step = {
    id: `${sessionID}-assistant`,
    type: "assistant",
    model,
    tokens: {
      input: options.input,
      output: 1,
      ...(options.missing ? {} : { reasoning: 1 }),
      cache: { read: 1, write: 1 },
    },
    time: { created: start, completed: start + options.duration },
    ...(options.retry
      ? { retry: { attempt: 1, at: start, error: { type: "ProviderError" } } }
      : {}),
    ...(options.failed ? { error: { type: "ProviderError" } } : {}),
    content: [
      {
        type: "tool",
        name: "execute",
        state: {
          status: "completed",
          metadata: {
            toolCalls: [
              { tool: "lz-get-task", status: "completed", input: { private: "not retained" } },
            ],
          },
        },
      },
    ],
  }
  const reports = [
    ...(options.reportChildren ?? []).map((childID, i) => ({
      id: `${inputID}-${i}`,
      type: "synthetic",
      metadata: { source: "subagent", childID },
    })),
    ...(options.outcomeNotice
      ? [
          {
            id: options.outcomeNotice.lazersMessageID,
            type: "synthetic",
            metadata: options.outcomeNotice,
          },
        ]
      : []),
  ]
  const boundaries = options.review?.inputs.map((id) => ({
    id,
    type: "user",
    metadata: {
      lazersIntegrationReviewID: options.review?.wrongInput ? "foreign" : options.review?.id,
    },
  }))
  const measuredBoundaries = reports.length ? reports : boundaries
  const page: unknown[] = measuredBoundaries?.length
    ? measuredBoundaries.flatMap((report, i) => [
        report,
        {
          ...step,
          id: `${sessionID}-assistant-${i}`,
          time: {
            created: start + i * options.duration,
            completed: start + (i + 1) * options.duration,
          },
        },
      ])
    : [{ id: inputID, type: "user", text: "not retained" }, step]
  if (options.shared)
    page.push({ id: `${inputID}-shared`, type: "user", text: "not retained either" })
  page.push({ id: `${sessionID}-idle`, type: "idle" })
  const count = measuredBoundaries?.length || 1
  repository.atomic((db) => {
    writeTranscriptPage(
      db,
      repository.projectDirectory,
      sessionID,
      UNREAD_TRANSCRIPT,
      page,
      undefined,
    )
    writeHostSession(db, repository.projectDirectory, "project", sessionID, {
      id: sessionID,
      projectID: "project",
      parentID: options.parentID === undefined ? "owner" : options.parentID,
      agent: options.review
        ? "auditor"
        : reports.length
          ? "architect"
          : options.builder
            ? "gambit-builder"
            : "lazers-implementor",
      title: "Owned input",
      directory: options.directory ?? repository.projectDirectory,
      archived: false,
      busy: false,
      outcome: options.failed ? "failed" : "succeeded",
      model: { ...model, variant: options.builder ? null : "high" },
      tokensIn: options.input * count + (options.auxiliary ?? 0),
      tokensOut: count,
      tokensReasoning: count,
      tokensCacheRead: count,
      tokensCacheWrite: count,
      createdAt: start,
      updatedAt: Date.now(),
    })
  })
}

export function workerOutcome(
  repository: TaskRepository,
  attempt: AttemptRow,
  target: string,
  delivered: boolean,
) {
  const metadata: OutcomeOwnership = {
    lazersKind: "runner-outcome",
    lazersProjectID: "project",
    lazersProjectDirectory: repository.projectDirectory,
    lazersPlanID: attempt.plan_id,
    lazersOutboxID: `outcome-${attempt.id}`,
    lazersMessageID: `notice-${attempt.id}`,
    lazersSessionID: target,
    lazersStatus: "task-accepted",
    lazersVersion: 1,
  }
  repository.atomic((db) => {
    db.query(
      `INSERT INTO runner_outbox(id,plan_id,session_id,message_id,payload,state,resume,metadata)
       VALUES(?,?,?,?,'{}',?,1,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state`,
    ).run(
      metadata.lazersOutboxID,
      attempt.plan_id,
      target,
      metadata.lazersMessageID,
      delivered ? "delivered" : "pending",
      JSON.stringify(metadata),
    )
    if (delivered)
      addOutboxReceipt(db, metadata.lazersOutboxID, {
        kind: "host-admitted",
        sessionID: target,
        coalescedOutboxIDs: [metadata.lazersOutboxID],
      })
  })
  return metadata
}

function settleWorker(repository: TaskRepository, attempt: AttemptRow, failed: boolean) {
  const at = Date.now() + 1
  repository.atomic((db) => {
    db.query(
      `INSERT INTO runner_effects(id,plan_id,task_id,attempt_id,kind,state,payload,fence)
      VALUES(?,?,?,?,'session','completed',?,1)`,
    ).run(
      `create-${attempt.id}`,
      attempt.plan_id,
      attempt.task_id,
      attempt.id,
      JSON.stringify({ sessionID: attempt.session_id }),
    )
    db.query("UPDATE runner_attempts SET state=? WHERE id=?").run(
      failed ? "failed" : "accepted",
      attempt.id,
    )
    db.query(
      `INSERT INTO runner_evidence(id,plan_id,task_id,attempt_id,kind,artifact,body,created_at)
      VALUES(?,?,?,?,'verification','artifact',?,?)`,
    ).run(
      `check-${attempt.id}`,
      attempt.plan_id,
      attempt.task_id,
      attempt.id,
      JSON.stringify({
        id: "checks",
        command: "bun test",
        exitCode: failed ? 1 : 0,
        startedAt: at,
        endedAt: at + 2,
        stdout: "",
        stderr: "",
        timedOut: false,
        aborted: false,
      }),
      at,
    )
  })
}

type EconomicMode = "cost" | "effort" | "none"

function finishTrial(
  f: Awaited<ReturnType<typeof fixture>>,
  attempt: AttemptRow,
  mode: EconomicMode,
  treatment: boolean,
  index: number,
) {
  const parent = f.runner.plan(attempt.plan_id)!.owner
  nativeMeasurements(f.repository, attempt.session_id, attempt.message_id, {
    input: mode === "cost" && treatment ? 10 + (index % 2) : 30 + (index % 2),
    duration: mode === "effort" && treatment ? 10 + (index % 2) : 40 + (index % 2),
    parentID: parent,
    directory: attempt.workspace,
  })
  const failed = index === 0
  settleWorker(f.repository, attempt, failed)
  f.runner.move(attempt.plan_id, attempt.task_id, "VERIFY")
  f.runner.move(attempt.plan_id, attempt.task_id, failed ? "FAIL" : "ACCEPT")
  nativeMeasurements(f.repository, parent, "report", {
    input: 2,
    duration: 4,
    reportChildren: [attempt.session_id],
    parentID: null,
  })
}

export async function economicFixture(mode: EconomicMode = "cost") {
  const f = await fixture()
  // Reuse a real local commit object without inventing a Git author or fetching
  // any network resource. Fixture source files remain an explicitly hashed overlay.
  for (const args of [
    ["fetch", "--quiet", "--depth=1", process.cwd(), "HEAD"],
    ["update-ref", "HEAD", "FETCH_HEAD"],
  ]) {
    const result = Bun.spawnSync(["git", "-C", f.root, ...args])
    if (result.exitCode) throw new Error(result.stderr.toString())
  }
  ensureTranscriptMetaSchema(f.repository)
  f.gambits.setSettings(f.projectKey, { initializedAt: Date.now() })
  f.gambits.moveRun(f.run.id, "waiting-capacity", {})
  f.gambits.moveRun(f.run.id, "creating", {})
  f.gambits.moveRun(f.run.id, "running", {})
  nativeMeasurements(f.repository, f.run.sessionID, f.run.messageID, {
    input: 80,
    duration: 80,
    builder: true,
  })
  f.gambits.moveRun(f.run.id, "completed", {})
  nativeMeasurements(f.repository, "owner", "init-report", {
    input: 2,
    duration: 4,
    reportChildren: [f.run.sessionID],
    parentID: null,
  })
  const template = await f.taskAndAttempt(
    "template",
    "lazers-implementor",
    "with",
    "parent-template",
    "isolated",
  )
  await f.fetch(template)
  const task = f.repository.get(template.task_id)!
  const receipt = deliveryPage(f.repository, f.projectKey)[0]!.receipt
  const trial = (name: string, arm: "with" | "without") => {
    let taskID = ""
    for (;;) {
      taskID = crypto.randomUUID()
      const withArm =
        Number.parseInt(
          fingerprint({
            project: f.projectKey,
            candidate: f.candidate.id,
            task: taskID,
            revision: 1,
          }).slice(0, 8),
          16,
        ) < 0x80000000
      if (withArm === (arm === "with")) break
    }
    f.repository.insert({ ...task, id: taskID })
    const plan = f.runner.submit(
      {
        requestID: name,
        objective: "Measured ordinary run",
        baseCommit: template.base_commit!,
        workspaceMode: "isolated",
        nodes: [{ taskID, revision: 1 }],
        dependencies: [],
        integrationOrder: [taskID],
        verification: task.proposal.verification,
        acceptance: task.proposal.acceptance,
      },
      `parent-${name}`,
    )
    f.runner.move(plan.planID, taskID, "READY")
    f.runner.move(plan.planID, taskID, "DISPATCH")
    const id = crypto.randomUUID()
    const sessionID = `ses-${name}`
    const messageID = `msg-${name}`
    const workspace = join(f.root, "worktrees", name)
    mkdirSync(workspace, { recursive: true })
    return f.repository.atomic((db) => {
      db.query(
        `INSERT INTO runner_attempts
        (id,plan_id,task_id,number,session_id,message_id,workspace,base_commit,policy,state,started_at)
        VALUES(?,?,?,1,?,?,?,?,?,'running',?)`,
      ).run(
        id,
        plan.planID,
        taskID,
        sessionID,
        messageID,
        workspace,
        template.base_commit,
        template.policy,
        Date.now(),
      )
      reserveDelivery(
        db,
        {
          ...receipt,
          id: crypto.randomUUID(),
          taskID,
          planID: plan.planID,
          attemptID: id,
          sessionID,
          messageID,
          assignedMessageID: messageID,
          workspace,
          triggerKey: `trial:${taskID}`,
        },
        "candidate",
      )
      return db.query<AttemptRow, [string]>("SELECT * FROM runner_attempts WHERE id=?").get(id)!
    })
  }
  const attempts: AttemptRow[] = []
  for (let i = 0; i < 80; i++) {
    for (const arm of ["with", "without"] as const) {
      const attempt = i === 0 && arm === "with" ? template : trial(`${arm}-${i}`, arm)
      attempts.push(attempt)
      finishTrial(f, attempt, mode, arm === "with", i)
    }
  }
  let index = quoteIndex()
  const readIndex: ManagedUsageIndexReader = async () => ({ index, freshness: "current" })
  const reconcile = async (reader = readIndex) => {
    for (let i = 0; i < 20; i++) {
      await reconcileEvaluation(f.repository, f.projectKey, Date.now(), reader)
      const pending = f.repository.read((db) =>
        db
          .query(
            `SELECT 1 FROM gambit_evaluation_cursor WHERE project_key=? AND
         (delivery_after<>0 OR builder_completed<>builder_revision)`,
          )
          .get(f.projectKey),
      )
      if (!pending) return
    }
    throw new Error("Fixture reconciliation did not finish")
  }
  return {
    ...f,
    attempts,
    reconcile,
    readIndex,
    reprice: (next: CurrentPriceIndex) => {
      index = next
    },
  }
}

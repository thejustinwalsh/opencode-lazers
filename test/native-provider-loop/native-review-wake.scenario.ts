import { $ } from "bun"
import { test, expect } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, rmSync } from "node:fs"
import { ArchitectContact } from "../../src/runner/architect-contact-rpc.ts"
import { GLOBAL_SCOPE } from "../../src/projects/setting-schemas.ts"
import { RECOVERY_STALE_MS } from "../../src/runner/recovery-bundle.ts"
import { sharedScheduler, schedulerProjectKey } from "../../src/runner/scheduler-coordinator.ts"
import { withNativeServer } from "./native-server.fixture.ts"
import { RECEIPT_PATH, WRITE_TOOL, type ScriptedReply } from "./native-host.fixture.ts"
import {
  TASK_TOOL,
  PLAN_TOOL,
  EXECUTE_TOOL,
  NATIVE_MODEL,
  nativeTaskProposal,
  nativePlanInput,
  codeModeCall,
  implementationResult,
  readTaskCode,
  resultOf,
  waitFor,
} from "./native-scheduler-support.ts"

const finished = { kind: "text", text: "Turn complete." } as const
const call = (tool: string, input: unknown, id: string): ScriptedReply => ({
  kind: "tool",
  name: EXECUTE_TOOL,
  id,
  input: codeModeCall(tool, input),
})

const selfEvaluationPacket = {
  worked: "The audit report covers the reviewed candidate.",
  wentWrong: "The initial coverage declaration was incomplete.",
  struggled: "The first check omitted a required coverage entry.",
  recommendations: "Keep the recorded coverage and report the settled verdict.",
}

test("only the owning Architect wakes for a settled review across a native restart", async () => {
  let failingNotice: { sessionID: string; messageID: string; sends: number } | undefined
  const exerciseRestart: Parameters<typeof withNativeServer>[0] = async (
    client,
    fixture,
    lifecycle,
  ) => {
    const location = { directory: fixture.root }
    const architect = () =>
      client.session.create({ location, agent: "architect", model: NATIVE_MODEL })
    const planner = await architect()
    const bound = await architect()
    const contact = client.rpc(ArchitectContact)
    const setContact = (state: "paused" | "enabled") => contact.set({ state }, { location })
    await setContact("paused")
    const database = new Database(`${fixture.dataDirectory}/tasks.sqlite`)
    const readPlan = () =>
      database
        .query<{ id: string; artifact: string }, []>(
          `SELECT id,artifact FROM runner_plans WHERE state='accepted' LIMIT 1`,
        )
        .get()
    const review = () =>
      database
        .query<
          {
            id: string
            session_id: string
            state: string
            architect_session_id: string
            final_commit: string | null
            report_json: string | null
            completion_json: string | null
          },
          []
        >(
          `SELECT id,session_id,state,architect_session_id,final_commit,report_json,completion_json FROM runner_integration_reviews LIMIT 1`,
        )
        .get()
    const startBranch = "native-review-target"
    await $`git -C ${fixture.root} switch -c ${startBranch}`.quiet()
    const prompts = new Map<string, (() => ScriptedReply | Promise<ScriptedReply>)[]>()
    const auditorReport = fixture.provider.deferReply()
    const correctedReport = fixture.provider.deferReply()
    const packetRequest = fixture.provider.deferReply()
    let auditorCalls = 0
    let workerCalls = 0
    let workerSessionID: string | undefined
    let busyArchitectReply: Promise<ScriptedReply> | undefined
    const realNow = Date.now
    let offset = 0
    Date.now = () => realNow() + offset
    try {
      fixture.provider.respondWith((request) => {
        if (request.kind !== "primary") return finished
        if (request.agent === "auditor" && !review()) {
          workerSessionID = request.sessionID
          if (++workerCalls === 1)
            return {
              kind: "tool",
              name: EXECUTE_TOOL,
              id: "write-audit-evidence",
              input: {
                code: `await tools[${JSON.stringify(WRITE_TOOL)}]({content:"reviewed"});return await tools["lz-complete-audit"](${JSON.stringify({ summary: implementationResult.summary, evidence: implementationResult.evidence, findings: [], commitMessage: implementationResult.commitMessage, commitPaths: [RECEIPT_PATH], leaveUncommittedPaths: [] })});`,
              },
            }
          if (workerCalls === 2)
            return {
              kind: "tool",
              name: EXECUTE_TOOL,
              id: "audit-worker-self-evaluation",
              input: codeModeCall("lz-complete-audit", {
                selfEvaluation: selfEvaluationPacket,
              }),
            }
          return finished
        }
        if (request.agent === "auditor") {
          auditorCalls++
          if (auditorCalls === 1) return auditorReport.promise
          if (auditorCalls === 2) return correctedReport.promise
          if (auditorCalls === 3) return packetRequest.promise
          if (auditorCalls === 4)
            return call(
              "lz-report-integration-review",
              {
                findings: [],
                fixes: [],
                coverage: { selected: [], omitted: [], uncertain: [] },
                checks: [],
                finalCommit: readPlan()!.artifact,
                concerns: [],
                selfEvaluation: selfEvaluationPacket,
              },
              "audit-self-evaluation-after-restart",
            )
          return finished
        }
        if (request.sessionID === planner.id && busyArchitectReply) return busyArchitectReply
        return prompts.get(request.sessionID)?.shift()?.() ?? finished
      })
      prompts.set(planner.id, [
        () =>
          call(
            TASK_TOOL,
            nativeTaskProposal({
              idempotencyKey: "native-review-wake",
              objective: "Write the candidate receipt",
              file: RECEIPT_PATH,
              verificationID: "receipt",
              content: "reviewed",
            }),
            "task",
          ),
        () =>
          call(
            PLAN_TOOL,
            {
              ...nativePlanInput({
                requestID: "review-plan",
                title: "Candidate review",
                objective: "Review the native receipt",
                taskIDs: [resultOf(fixture.provider, TASK_TOOL).taskID!],
                verificationID: "combined",
              }),
              workerAgent: "auditor",
            },
            "plan",
          ),
      ])
      await client.session.prompt({ sessionID: planner.id, text: "Submit the task and its plan." })
      await waitFor(() => workerCalls >= 2 || undefined, "Auditor worker self-evaluation")
      const plan = await waitFor(() => readPlan() ?? undefined, "accepted native candidate")
      await client.experimental.session.wait({ sessionID: planner.id })
      prompts.get(planner.id)!.push(
        () =>
          ({
            kind: "tool",
            name: EXECUTE_TOOL,
            id: "architect-read-handoff",
            input: readTaskCode(
              resultOf(fixture.provider, TASK_TOOL).taskID!,
              `return task.execution?.handoff ?? task.handoff ?? task;`,
            ),
          }) as ScriptedReply,
        () => ({ kind: "text", text: "The Architect read the durable review handoff." }),
      )
      database
        .query(
          `INSERT INTO lazers_settings(scope,name,value,updated_at)
           VALUES(?,?,?,?)
           ON CONFLICT(scope,name) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`,
        )
        .run(
          GLOBAL_SCOPE,
          "decisionModel",
          JSON.stringify({
            kind: "external",
            providerID: "lazers-native-decision",
            modelID: "fixture",
          }),
          Date.now(),
        )
      fixture.provider.decisionRepliesEnabled = true
      prompts.set(bound.id, [
        () =>
          call(
            "lz-integration-review",
            {
              requestID: "stage",
              action: "stage",
              planID: plan.id,
              targetBranch: startBranch,
              artifact: plan.artifact,
              reason: "Review this candidate.",
            },
            "stage",
          ),
        () =>
          call(
            "lz-integration-review",
            { requestID: "start", action: "start", reviewID: review()!.id },
            "start",
          ),
        () => ({ kind: "text", text: "The Architect read the durable review handoff." }),
      ])
      await client.session.prompt({
        sessionID: bound.id,
        text: "Stage and start the Auditor's review.",
      })
      await client.experimental.session.wait({ sessionID: bound.id })
      await waitFor(() => auditorCalls === 1 || undefined, "Auditor's active native request")
      const round = review()!
      expect(round.architect_session_id).toBe(planner.id)
      const phase = () =>
        database
          .query<{ phase: string; session_id: string }, [string]>(
            "SELECT phase,session_id FROM runner_task_phases WHERE operation_id=?",
          )
          .get(round.id)
      await waitFor(() => phase()?.phase === "audit" || undefined, "persisted Auditor assignment")
      expect(phase()?.session_id).toBe(round.session_id)
      // A service upgraded with this reminder already queued must recheck it at admission.
      database
        .query(
          `INSERT INTO runner_outbox(id,plan_id,session_id,message_id,payload,state,resume)
        VALUES('legacy-stale-review',?,?, 'msg_legacy_stale_review',?, 'pending',1)`,
        )
        .run(
          plan.id,
          planner.id,
          JSON.stringify({
            status: "recovery-bundle",
            version: 1,
            items: [{ kind: "accepted-unintegrated", planID: plan.id }],
          }),
        )
      const auditor = await client.session.get({ sessionID: round.session_id })
      expect(auditor.parentID).toBeUndefined()
      const key = schedulerProjectKey(database.filename, fixture.root, planner.projectID)
      const reconcile = async () => {
        if ((await contact.get({}, { location })).state === "enabled") await setContact("paused")
        let started = false
        let completed = false
        const stop = sharedScheduler.watch(key, ({ status }) => {
          if (status === "draining") started = true
          if (started && status === "scheduled") completed = true
        })
        try {
          await setContact("enabled")
          await waitFor(() => completed || undefined, "completed scheduler pass")
        } finally {
          stop()
        }
      }
      const first = fixture.provider.modelRequests.length
      const wakes = () =>
        fixture.provider.modelRequests
          .slice(first)
          .filter((r) => r.agent === "architect" && r.kind === "primary")
          .map((r) => r.sessionID)
      offset = RECOVERY_STALE_MS + 60_000
      await reconcile()
      expect(wakes()).toEqual([])
      expect(
        database
          .query<{ state: string }, []>(
            "SELECT state FROM runner_outbox WHERE id='legacy-stale-review'",
          )
          .get()?.state,
      ).toBe("superseded")
      expect(
        database
          .query<{ n: number }, []>(
            "SELECT count(*) AS n FROM runner_outbox WHERE json_extract(payload,'$.status')='recovery-bundle' AND id<>'legacy-stale-review'",
          )
          .get()?.n,
      ).toBe(0)
      auditorReport.settle(
        call(
          "lz-report-integration-review",
          {
            findings: [],
            fixes: [],
            coverage: { selected: ["undeclared"], omitted: [], uncertain: [] },
            checks: [],
            finalCommit: plan.artifact,
            concerns: [],
          },
          "incomplete-audit",
        ),
      )
      await waitFor(() => auditorCalls === 2 || undefined, "Auditor reading its check failure")
      const auditorPrompt = fixture.provider.requests
        .filter(
          (r) => r.agent === "auditor" && r.sessionID === round.session_id && r.kind === "primary",
        )
        .at(-1)
      const initialAuditorPrompt = fixture.provider.requests.find(
        (r) => r.agent === "auditor" && r.sessionID === workerSessionID && r.kind === "primary",
      )
      const auditorTaskID = resultOf(fixture.provider, TASK_TOOL).taskID!
      expect(JSON.stringify(initialAuditorPrompt?.prompt)).toContain("Audit")
      expect(JSON.stringify(initialAuditorPrompt?.prompt)).not.toContain("Implement task")
      expect(JSON.stringify(auditorPrompt?.prompt)).toContain("Checks were not declared")
      expect(JSON.stringify(auditorPrompt?.prompt)).not.toContain("Merge the final commit")
      expect(review()?.state).toBe("running")
      expect(phase()).toEqual({ phase: "audit", session_id: round.session_id })
      await reconcile()
      expect(wakes()).toEqual([])
      correctedReport.settle(
        call(
          "lz-report-integration-review",
          {
            findings: [],
            fixes: [],
            coverage: { selected: [], omitted: [], uncertain: [] },
            checks: [],
            finalCommit: plan.artifact,
            concerns: [],
          },
          "report",
        ),
      )
      await waitFor(() => auditorCalls === 3 || undefined, "Auditor self-evaluation packet request")
      const packetReply = fixture.provider.toolExecutions
        .filter((execution) => execution.tool === "lz-report-integration-review")
        .at(-1)
      expect(packetReply?.content).toContain("need-self-eval-packet")
      expect(review()?.state).toBe("running")
      await reconcile()
      expect(wakes()).toEqual([])
      expect(phase()).toEqual({ phase: "audit", session_id: round.session_id })
      // Restart while the Auditor owes its self-evaluation packet. The durable
      // completion state must reissue that request to the same native session.
      database
        .query(
          `INSERT INTO runner_outbox(id,plan_id,session_id,message_id,payload,state,resume)
        VALUES('legacy-health',?,?,'msg_legacy_health',?,'pending',1)`,
        )
        .run(
          plan.id,
          planner.id,
          JSON.stringify({
            status: "worker-health-check",
            taskID: resultOf(fixture.provider, TASK_TOOL).taskID,
            version: 1,
          }),
        )
      await lifecycle.restart()
      await waitFor(async () => {
        await client.agent.list({ location })
        return await contact.get({}, { location }).catch(() => undefined)
      }, "restarted plugin registration")
      await reconcile()
      await setContact("paused")
      expect(wakes()).toEqual([])
      await waitFor(() => auditorCalls === 4 || undefined, "Auditor packet after restart")
      expect(wakes()).toEqual([])
      const packetExecution = await waitFor(
        () =>
          fixture.provider.toolExecutions.find(
            (execution) => execution.callID === "audit-self-evaluation-after-restart",
          ) || undefined,
        "Auditor packet tool execution",
      )
      expect(packetExecution.status, packetExecution.error).toBe("completed")
      expect(packetExecution.content).toContain("passed")
      await waitFor(
        () => (fixture.provider.decisionRequests.length > 0 ? true : undefined),
        "typed Jev decision request",
      )
      expect(fixture.provider.decisionRequests.length).toBeGreaterThan(0)
      const settledReview = await waitFor(() => {
        const current = review()
        if (current?.state !== "reported" || !current.report_json || !current.completion_json)
          return undefined
        return current
      }, "persisted settled Auditor review")
      expect(settledReview.final_commit).toBe(plan.artifact)
      expect(JSON.parse(settledReview.report_json!).finalCommit).toBe(plan.artifact)
      expect(JSON.parse(settledReview.report_json!).findings).toEqual([])
      expect(JSON.parse(settledReview.completion_json!)).toMatchObject({
        routeState: "passed",
        packet: selfEvaluationPacket,
      })
      expect(phase()).toEqual({ phase: "settling", session_id: round.session_id })
      expect(
        database.query("SELECT state FROM runner_outbox WHERE id='legacy-health'").get(),
      ).toEqual({ state: "superseded" })
      await client.experimental.session.wait({ sessionID: round.session_id })
      const architectPrimaryRequests = () =>
        fixture.provider.requests.filter(
          (request) =>
            request.sessionID === planner.id &&
            request.agent === "architect" &&
            request.kind === "primary",
        )
      const beforeBusyArchitectRequests = architectPrimaryRequests().length
      const busyReply = fixture.provider.deferReply()
      busyArchitectReply = busyReply.promise
      const busyTurn = client.session
        .prompt({
          sessionID: planner.id,
          text: "Keep this Architect turn active while the review notice is delivered.",
        })
        .catch(() => undefined)
      await waitFor(
        () =>
          fixture.provider.modelRequests.filter(
            (request) => request.sessionID === planner.id && request.kind === "primary",
          ).length > beforeBusyArchitectRequests || undefined,
        "busy Architect turn",
      )
      const pendingReview = await waitFor(
        () =>
          database
            .query<{ message_id: string }, [string, string]>(
              `SELECT message_id FROM runner_outbox WHERE session_id=? AND state='pending'
                AND json_extract(payload, '$.status')='integration-review'
                AND json_extract(payload, '$.reviewID')=? AND json_extract(payload, '$.state')='reported'`,
            )
            .get(planner.id, round.id) ?? undefined,
        "review pending while Architect wakes are paused",
      )
      expect(
        (await client.session.inbox.list({ sessionID: planner.id })).some(
          (entry) => entry.id === pendingReview.message_id,
        ),
      ).toBe(false)
      failingNotice = { sessionID: planner.id, messageID: pendingReview.message_id, sends: 0 }
      await reconcile()
      offset += 16_000
      await reconcile()
      expect(
        failingNotice.sends,
        "retries both address the same native notice",
      ).toBeGreaterThanOrEqual(2)
      expect(
        database
          .query("SELECT state FROM runner_outbox WHERE message_id=?")
          .get(pendingReview.message_id),
      ).toEqual({ state: "pending" })
      expect(
        database
          .query(
            "SELECT json_extract(payload,'$.reason') AS reason FROM runner_transitions WHERE plan_id=? AND event='OUTCOME_DELIVERY_FAILED' AND json_extract(payload,'$.messageID')=?",
          )
          .all(plan.id, pendingReview.message_id),
      ).toEqual([
        { reason: expect.stringContaining("reconcile the plan after access is restored") },
      ])
      expect(architectPrimaryRequests()).toHaveLength(beforeBusyArchitectRequests + 1)
      failingNotice = undefined
      await reconcile()
      const queuedReview = await waitFor(
        async () =>
          (await client.session.inbox.list({ sessionID: planner.id })).find(
            (entry) =>
              entry.type === "synthetic" &&
              entry.payload.metadata?.lazersStatus === "integration-review",
          ) || undefined,
        "integration-review notice in the busy Architect inbox",
      )
      expect(queuedReview.id).toBe(pendingReview.message_id)
      await expect(
        client.session.message.get({ sessionID: planner.id, messageID: queuedReview.id }),
      ).rejects.toMatchObject({ _tag: "MessageNotFoundError" })
      expect(architectPrimaryRequests()).toHaveLength(beforeBusyArchitectRequests + 1)
      await client.session.interrupt({ sessionID: planner.id })
      busyReply.settle(finished)
      await busyTurn
      busyArchitectReply = undefined
      await client.experimental.session.wait({ sessionID: planner.id })
      expect(
        await client.session.inbox
          .list({ sessionID: planner.id })
          .then((entries) => entries.find((entry) => entry.id === queuedReview.id)),
      ).toMatchObject({ id: queuedReview.id })
      expect(
        await contact.resume({ sessionID: planner.id, messageID: "msg_not_owned" }, { location }),
      ).toEqual({ resumed: false })
      expect(
        await contact.resume({ sessionID: bound.id, messageID: queuedReview.id }, { location }),
      ).toEqual({ resumed: false })
      expect(
        await contact.resume({ sessionID: planner.id, messageID: queuedReview.id }, { location }),
      ).toEqual({ resumed: true })
      await waitFor(
        () =>
          architectPrimaryRequests().length === beforeBusyArchitectRequests + 2 ? true : undefined,
        "bound Architect decision",
      )
      expect(architectPrimaryRequests()).toHaveLength(beforeBusyArchitectRequests + 2)
      await client.experimental.session.wait({ sessionID: planner.id })
      expect(
        await client.session.message.get({ sessionID: planner.id, messageID: queuedReview.id }),
      ).toMatchObject({ id: queuedReview.id, type: "synthetic" })
      expect(
        await contact.resume({ sessionID: planner.id, messageID: queuedReview.id }, { location }),
      ).toEqual({ resumed: false })
      await reconcile()
      expect([...new Set(wakes())]).toEqual([planner.id])
      expect(wakes()).not.toContain(bound.id)
      expect(phase()).toEqual({ phase: "decision", session_id: planner.id })
      const handoffRead = fixture.provider.toolExecutions.find(
        (execution) => execution.callID === "architect-read-handoff",
      )
      expect(handoffRead?.sessionID).toBe(planner.id)
      expect(handoffRead?.status, handoffRead?.error).toBe("completed")
      expect(handoffRead?.content).toContain(auditorTaskID)
      expect(handoffRead?.content).toContain("binding")
      expect(handoffRead?.content).toContain("nextDuty")
      expect(handoffRead?.content).toContain("acceptedResult")
      const architectDecisionRequest = fixture.provider.requests
        .filter((request) => request.sessionID === planner.id && request.kind === "primary")
        .at(-1)
      const architectDecisionPrompt = JSON.stringify(architectDecisionRequest?.prompt)
      expect(architectDecisionPrompt).toContain(auditorTaskID)
      expect(architectDecisionPrompt).toContain("integration-review")
      expect(architectDecisionPrompt).toContain("Auditor")
      expect(architectDecisionPrompt).toContain(round.id)
      expect(architectDecisionPrompt).toContain(plan.artifact)
      expect(architectDecisionPrompt).toContain(selfEvaluationPacket.recommendations)
      expect(architectDecisionPrompt).toContain(`Architect for decisions: ${planner.id}`)
      const nativeSessions = await client.session.list({ limit: 100 })
      expect(
        nativeSessions.data
          .filter((s) => s.agent === "architect")
          .map((s) => s.id)
          .sort(),
      ).toEqual([planner.id, bound.id].sort())
      expect(
        (await client.message.list({ sessionID: planner.id, limit: 40 })).data.filter(
          (m) => m.type === "synthetic" && m.metadata?.lazersStatus === "integration-review",
        ),
      ).toHaveLength(1)
      if (!workerSessionID) throw new Error("The native Auditor session was not recorded")
      const workerSession = await client.session.get({ sessionID: workerSessionID })
      const workerReceipt = `${workerSession.location.directory}/${RECEIPT_PATH}`
      expect(existsSync(workerReceipt)).toBe(true)
      rmSync(workerReceipt)
    } finally {
      correctedReport.settle(finished)
      auditorReport.settle(finished)
      packetRequest.settle(finished)
      Date.now = realNow
      database.close()
    }
  }
  await withNativeServer(
    exerciseRestart,
    async (request) => {
      const fault = failingNotice
      if (!fault) return
      const path = new URL(request.url).pathname
      if (request.method !== "POST" || !path.endsWith("/synthetic")) return
      const input = await request.clone().json()
      if (
        path !== `/api/session/${fault.sessionID}/synthetic` ||
        (input.id !== fault.messageID && input.metadata?.lazersMessageID !== fault.messageID)
      )
        return
      fault.sends++
      return new Response(null, { status: 404 })
    },
    "sample",
  )
})

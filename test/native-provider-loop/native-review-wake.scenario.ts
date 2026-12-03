import { $ } from "bun"
import { test, expect } from "bun:test"
import { Database } from "bun:sqlite"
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

test("only the bound Architect wakes for a settled review across a native restart", async () => {
  await withNativeServer(async (client, fixture, lifecycle) => {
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
        .query<{ id: string; session_id: string; state: string; architect_session_id: string }, []>(
          `SELECT id,session_id,state,architect_session_id FROM runner_integration_reviews LIMIT 1`,
        )
        .get()
    const startBranch = (await $`git -C ${fixture.root} branch --show-current`.text()).trim()
    const prompts = new Map<string, (() => ScriptedReply | Promise<ScriptedReply>)[]>()
    const auditorReport = fixture.provider.deferReply()
    const correctedReport = fixture.provider.deferReply()
    const packetRequest = fixture.provider.deferReply()
    let auditorCalls = 0
    let workerCalls = 0
    const realNow = Date.now
    let offset = 0
    Date.now = () => realNow() + offset
    try {
      fixture.provider.respondWith((request) => {
        if (request.kind !== "primary") return finished
        if (request.agent === "auditor" && !review()) {
          if (++workerCalls === 1)
            return {
              kind: "tool",
              name: EXECUTE_TOOL,
              id: "write-audit-evidence",
              input: {
                code: `await tools[${JSON.stringify(WRITE_TOOL)}]({content:"reviewed"});return await tools["lz-complete-audit"](${JSON.stringify({ summary: implementationResult.summary, evidence: implementationResult.evidence, findings: [] })});`,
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
      ])
      await client.session.prompt({
        sessionID: bound.id,
        text: "Stage and start the Auditor's review.",
      })
      await client.experimental.session.wait({ sessionID: bound.id })
      await waitFor(() => auditorCalls === 1 || undefined, "Auditor's active native request")
      const round = review()!
      expect(round.architect_session_id).toBe(bound.id)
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
      expect(JSON.stringify(auditorPrompt?.prompt)).toContain("Checks were not declared")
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
      expect(phase()).toEqual({ phase: "settling", session_id: round.session_id })
      expect(
        database.query("SELECT state FROM runner_outbox WHERE id='legacy-health'").get(),
      ).toEqual({ state: "superseded" })
      await client.experimental.session.wait({ sessionID: round.session_id })
      await reconcile()
      await waitFor(() => wakes().length || undefined, "bound Architect decision")
      await client.experimental.session.wait({ sessionID: bound.id })
      await reconcile()
      expect(wakes()).toEqual([bound.id])
      expect(phase()).toEqual({ phase: "decision", session_id: bound.id })
      const nativeSessions = await client.session.list({ limit: 100 })
      expect(
        nativeSessions.data
          .filter((s) => s.agent === "architect")
          .map((s) => s.id)
          .sort(),
      ).toEqual([planner.id, bound.id].sort())
      expect(
        (await client.message.list({ sessionID: bound.id, limit: 40 })).data.filter(
          (m) => m.type === "synthetic" && m.metadata?.lazersStatus === "integration-review",
        ),
      ).toHaveLength(1)
    } finally {
      correctedReport.settle(finished)
      auditorReport.settle(finished)
      packetRequest.settle(finished)
      Date.now = realNow
      database.close()
    }
  })
})

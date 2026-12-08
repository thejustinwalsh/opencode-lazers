import { $ } from "bun"
import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { GLOBAL_SCOPE } from "../../src/projects/setting-schemas.ts"
import {
  setupSkillMonorepo,
  skillQuestionBatches,
  workerAssignment,
} from "./skill-monorepo.fixture.ts"
import { withNativeServer } from "./native-server.fixture.ts"
import { RECEIPT_PATH, WRITE_TOOL, type ScriptedReply } from "./native-host.fixture.ts"
import {
  codeModeCall,
  EXECUTE_TOOL,
  IMPLEMENTATION_TOOL,
  implementationPacket,
  implementationResult,
  nativePlanInput,
  nativeTaskProposal,
  NATIVE_MODEL,
  PLAN_TOOL,
  TASK_TOOL,
  resultOf,
  submitSelfEvaluation,
  waitFor,
  writeAndReport,
} from "./native-scheduler-support.ts"

const finished = { kind: "text", text: "End of turn." } as const
const shell = (command: string, description: string, id: string): ScriptedReply => ({
  kind: "tool",
  name: "shell",
  input: { command, description },
  id,
})
const tool = (name: string, input: unknown, id: string): ScriptedReply => ({
  kind: "tool",
  name: EXECUTE_TOOL,
  id,
  input: codeModeCall(name, input),
})

test("one feature repairs a failed check, survives audit restart and lands on its target", async () => {
  const inventoryPath = "/api/experimental/shell/working-directories"
  let interruptInventory = false
  const reviewSends: string[] = []
  let interruptedNotice: string | undefined
  await withNativeServer(
    async (client, fixture, lifecycle) => {
      const location = { directory: fixture.root }
      const owner = await client.session.create({
        location,
        agent: "architect",
        model: NATIVE_MODEL,
      })
      using db = new Database(`${fixture.dataDirectory}/tasks.sqlite`)
      db.exec(`CREATE TABLE fixture_phases(task TEXT, phase TEXT, session TEXT);
      CREATE TRIGGER fixture_phase_insert AFTER INSERT ON runner_task_phases BEGIN
        INSERT INTO fixture_phases VALUES(new.task_id,new.phase,new.session_id); END;
      CREATE TRIGGER fixture_phase_update AFTER UPDATE OF phase ON runner_task_phases WHEN new.phase != old.phase BEGIN
        INSERT INTO fixture_phases VALUES(new.task_id,new.phase,new.session_id); END;`)
      const inventory = await fetch(new URL(inventoryPath, fixture.endpoint))
      const supported = inventory.status === 200 || process.platform !== "win32"
      expect([200, 404]).toContain(inventory.status)
      await inventory.body?.cancel()
      db.query(
        "INSERT OR REPLACE INTO lazers_settings(scope,name,value,updated_at) VALUES(?,?,?,?)",
      ).run(
        GLOBAL_SCOPE,
        "decisionModel",
        JSON.stringify({
          kind: "external",
          providerID: "lazers-native-decision",
          modelID: "fixture",
        }),
        Date.now(),
      )
      const branch = (await $`git -C ${fixture.root} branch --show-current`.text()).trim()
      const provider = fixture.provider
      provider.decisionRepliesEnabled = true
      const completed = (id: string) => provider.toolExecutions.find((e) => e.callID === id)
      const plan = () =>
        db
          .query<{ id: string; state: string; artifact: string; reason: string | null }, []>(
            "SELECT id,state,artifact,reason FROM runner_plans",
          )
          .get()
      const review = () =>
        db
          .query<
            {
              id: string
              state: string
              final_commit: string | null
              session_id: string
              problems_json: string
            },
            []
          >(
            "SELECT id,state,final_commit,session_id,problems_json FROM runner_integration_reviews ORDER BY rowid DESC LIMIT 1",
          )
          .get()
      const proposal = nativeTaskProposal({
        idempotencyKey: "feature-journey",
        objective: "Deliver the reviewed receipt to the target branch",
        file: RECEIPT_PATH,
        verificationID: "receipt",
        content: "ready",
      })
      proposal.writeScope.push("apps/api/src/routes.ts")
      proposal.createScope = [{ path: "apps/mobile/src/Receipt.tsx", purpose: "Mobile receipt" }]
      const pause = provider.deferReply()
      let workerTurns = 0
      let auditTurns = 0
      let taskID: string | undefined
      const sessions = new Set<string>()
      provider.respondWith((request) => {
        if (request.kind !== "primary") return finished
        if (request.agent === "implementor") {
          sessions.add(request.sessionID)
          if (completed("request-changes")) {
            if (!completed("revise-feature"))
              return shell(
                `printf 'ready\n\n' > ${RECEIPT_PATH} && git add -- ${RECEIPT_PATH} && git commit -m 'fix(receipt): include requested trailing newline'`,
                "Apply the requested change",
                "revise-feature",
              )
            if (!completed("revised-work"))
              return tool(
                IMPLEMENTATION_TOOL,
                { ...implementationResult, commitPaths: [], leaveUncommittedPaths: [] },
                "revised-work",
              )
            if (!completed("revised-packet"))
              return {
                kind: "tool",
                name: EXECUTE_TOOL,
                id: "revised-packet",
                input: submitSelfEvaluation(),
              }
            return finished
          }
          if (workerTurns === 0) {
            const first = workerAssignment(request)
            expect(first).toContain(
              'receipt-contract for "apps/api/src/routes.ts" (The billing service owns receipt serialization.)',
            )
            expect(first).not.toContain("backend for")
            expect(first).toContain('react-native for "apps/mobile/src/Receipt.tsx"')
            expect(first).not.toContain("react-web for")
            expect(skillQuestionBatches(provider)).toHaveLength(0)
          }
          workerTurns++
          if (workerTurns === 1)
            return {
              kind: "tool",
              name: EXECUTE_TOOL,
              id: "bad-write",
              input: writeAndReport(WRITE_TOOL, { file: RECEIPT_PATH, content: "broken" }),
            }
          if (workerTurns === 2) {
            expect(completed("bad-write")?.content).toContain("Fix the failure")
            return tool(WRITE_TOOL, { file: RECEIPT_PATH, content: "ready" }, "correct-file")
          }
          if (workerTurns === 3) {
            return shell(
              `git add -- ${RECEIPT_PATH} && git commit -m '${implementationResult.commitMessage}'`,
              "Commit the corrected receipt",
              "commit-feature",
            )
          }
          if (workerTurns === 4) {
            return tool(
              IMPLEMENTATION_TOOL,
              { ...implementationResult, commitPaths: [], leaveUncommittedPaths: [] },
              "corrected-work",
            )
          }
          if (workerTurns === 5)
            return {
              kind: "tool",
              name: EXECUTE_TOOL,
              id: "worker-packet",
              input: submitSelfEvaluation(),
            }
          return finished
        }
        if (request.agent === "auditor") {
          auditTurns++
          const report = {
            findings: [],
            fixes: [],
            coverage: { selected: [], omitted: [], uncertain: [] },
            checks: [],
            finalCommit: plan()!.artifact,
            concerns: [],
          }
          if (completed("request-changes")) {
            if (!completed("reaudit-work"))
              return tool("lz-report-integration-review", report, "reaudit-work")
            if (!completed("reaudit-packet"))
              return tool(
                "lz-report-integration-review",
                { ...report, selfEvaluation: implementationPacket },
                "reaudit-packet",
              )
            return finished
          }
          if (auditTurns === 1) return tool("lz-report-integration-review", report, "audit-work")
          if (auditTurns === 2) return pause.promise
          if (auditTurns === 3)
            return tool(
              "lz-report-integration-review",
              { ...report, selfEvaluation: implementationPacket },
              "audit-packet",
            )
          return finished
        }
        expect(request.sessionID).toBe(owner.id)
        if (!completed("read-skills"))
          return tool("lz-project-profile", { mode: "skill-map" }, "read-skills")
        expect(completed("read-skills")?.content).toContain("receipt-contract")
        if (!completed("configure-skills"))
          return tool(
            "lz-project-profile",
            {
              mode: "skill-map",
              expectedRevision: 0,
              skillRules: [
                {
                  path: "apps/api/",
                  skillID: "receipt-contract",
                  reason: "The billing service owns receipt serialization.",
                },
                {
                  path: "apps/mobile/",
                  skillID: "react-native",
                  reason: "The mobile package renders native views.",
                },
              ],
            },
            "configure-skills",
          )
        if (!completed("create-task")) return tool(TASK_TOOL, proposal, "create-task")
        taskID = resultOf(provider, TASK_TOOL).taskID!
        if (!completed("create-plan"))
          return tool(
            PLAN_TOOL,
            nativePlanInput({
              requestID: "feature-plan",
              title: "Land the receipt",
              objective: proposal.objective,
              taskIDs: [taskID],
              verificationID: "combined",
            }),
            "create-plan",
          )
        const p = plan()
        if (
          p?.state === "cleanup-blocked" &&
          (JSON.stringify(request.prompt).includes("shell directory inventory") || !supported)
        ) {
          if (supported && !completed("retry-cleanup")) {
            interruptInventory = false
            return tool(
              "lz-plan-command",
              {
                requestID: "retry-feature-cleanup",
                action: "integrated",
                planID: p.id,
                artifact: p.artifact,
                targetBranch: branch,
                reason: "Retry cleanup of the reviewed landing after inventory recovery.",
              },
              "retry-cleanup",
            )
          }
          return finished
        }
        if (p?.state !== "accepted") return finished
        const r = review()
        const revised = Boolean(completed("request-changes"))
        if (!r || r.state === "superseded")
          return tool(
            "lz-integration-review",
            {
              requestID: revised ? "stage-revision" : "stage-feature",
              action: "stage",
              planID: p.id,
              targetBranch: branch,
              artifact: p.artifact,
              reason: "Review accepted receipt.",
            },
            revised ? "stage-revision" : "stage-review",
          )
        if (!completed(revised ? "start-revision" : "start-review"))
          return tool(
            "lz-integration-review",
            {
              requestID: revised ? "start-revision" : "start-feature",
              action: "start",
              reviewID: r.id,
            },
            revised ? "start-revision" : "start-review",
          )
        if (r.state !== "reported") return finished
        if (!completed("inspect-review"))
          return tool(
            "lz-integration-review",
            { action: "inspect", reviewID: r.id },
            "inspect-review",
          )
        if (!revised)
          return tool(
            "lz-plan-command",
            {
              action: "request-changes",
              requestID: "return-feature",
              taskID,
              planID: p.id,
              reason: "Include the requested trailing newline.",
            },
            "request-changes",
          )
        if (!completed("merge-feature")) {
          expect(JSON.parse(r.problems_json)).toEqual([])
          expect(r.final_commit).toBe(p.artifact)
          interruptInventory = supported
          expect(p.artifact).toMatch(/^[0-9a-f]{40,64}$/)
          return shell(
            `git merge --ff-only ${p.artifact}`,
            "Land the reviewed commit on the local branch",
            "merge-feature",
          )
        }
        if (!completed("land-feature")) {
          return tool(
            "lz-plan-command",
            {
              requestID: "land-reviewed-feature",
              action: "integrated",
              planID: p.id,
              artifact: p.artifact,
              targetBranch: branch,
              reason: "Verified the completed audit and landed its candidate.",
            },
            "land-feature",
          )
        }
        return finished
      })
      try {
        await client.session.prompt({
          sessionID: owner.id,
          text: "Plan, implement, review, and land the receipt feature on the current local branch.",
        })
        await waitFor(() => auditTurns === 2 || undefined, "native Auditor packet request", 75_000)
        expect(completed("audit-work")?.content).toContain("need-self-eval-packet")
        const auditor = review()!.session_id
        await lifecycle.restart()
        await client.agent.list({ location })
        for (const call of [
          "audit-packet",
          "request-changes",
          "revised-packet",
          "reaudit-packet",
          "land-feature",
        ]) {
          await waitFor(() => completed(call), call)
        }
        const blockedNotice = await waitFor(
          () =>
            db
              .query<{ session_id: string; payload: string }, []>(
                "SELECT session_id,payload FROM runner_outbox WHERE json_extract(payload,'$.status')='cleanup-blocked' AND state='delivered'",
              )
              .get() ?? undefined,
          "delivery of the cleanup blocker to the Architect",
        )
        expect(blockedNotice.session_id).toBe(owner.id)
        expect(reviewSends).toHaveLength(2)
        expect(new Set(reviewSends).size).toBe(1)
        const blocker = JSON.parse(blockedNotice.payload)
        expect(blocker.reason).toContain(
          supported ? "HTTP 503" : "Unsupported OpenCode daemon transport",
        )
        expect(blocker.allowedActions).toContain("integrated")
        if (supported)
          await waitFor(
            () => plan()?.state === "integrated" || undefined,
            "verified target landing and completed cleanup",
          )
        else expect(plan()?.state).toBe("cleanup-blocked")
        const p = plan()!
        expect(completed("reaudit-packet")?.sessionID).toBe(review()?.session_id)
        expect(completed("revised-work")?.sessionID).toBe(completed("corrected-work")?.sessionID)
        expect(completed("request-changes")?.content).toContain("changes-requested")
        expect(completed("audit-packet")?.sessionID).toBe(auditor)
        expect(completed("land-feature")?.sessionID).toBe(owner.id)
        expect(completed("land-feature")?.content).toContain("cleanup-requested")
        expect(sessions.size).toBe(1)
        expect(await $`git -C ${fixture.root} rev-parse HEAD`.text()).toBe(p.artifact + "\n")
        expect(
          (await $`git -C ${fixture.root} show ${p.artifact + ":" + RECEIPT_PATH}`.text()).trim(),
        ).toBe("ready")
        expect(
          db.query("SELECT task_id,state FROM runner_attempts WHERE plan_id=?").all(p.id),
        ).toEqual([{ task_id: taskID, state: "accepted" }])
        const checks = db
          .query<{ code: number }, [string]>(
            "SELECT json_extract(receipt,'$.check.exitCode') AS code FROM runner_effects WHERE plan_id=? AND kind='verify:receipt' ORDER BY rowid",
          )
          .all(p.id)
        expect(checks.map((c) => c.code)).toEqual([1, 0, 0])
        const phases = db
          .query<{ phase: string }, [string]>(
            "SELECT phase FROM fixture_phases WHERE task=? ORDER BY rowid",
          )
          .all(taskID!)
          .map((row) => row.phase)
        const cleanups = db
          .query<{ state: string }, [string]>(
            "SELECT state FROM runner_effects WHERE plan_id=? AND kind='worktree-remove'",
          )
          .all(p.id)
        const transitions = db
          .query<{ event: string }, [string]>(
            "SELECT event FROM runner_transitions WHERE plan_id=? ORDER BY id",
          )
          .all(p.id)
          .map((r) => r.event)
        const required = [
          "PLAN_SUBMITTED",
          "ADMITTED",
          "READY",
          "DISPATCH",
          "WORKER_STARTED",
          "VERIFY",
          "CHECK_FEEDBACK",
          "VERIFY",
          "WORKER_STOPPED",
          "ACCEPT",
          "ARTIFACT_ACCEPTED",
          "PLAN_ACCEPTED",
          "REQUEST_CHANGES",
          "WORKER_STARTED",
          "ACCEPT",
          "PLAN_ACCEPTED",
          "INTEGRATION_RECORDED",
          "CLEANUP_BLOCKED",
        ]
        let next = 0
        for (const event of transitions) if (event === required[next]) next++
        expect(required.slice(next)).toEqual([])
        const acceptedCycle = [
          "assigned",
          "implementation",
          "checks",
          "implementation",
          "checks",
          "available",
          "combinedChecks",
          "available",
          "auditAssigned",
          "audit",
          "settling",
          "decision",
          "available",
        ]
        expect(phases).toEqual([
          "available",
          "assigned",
          "implementation",
          "checks",
          "implementation",
          ...acceptedCycle.slice(2),
          ...acceptedCycle,
        ])
        expect(completed("revised-packet")?.content).toContain(p.artifact)
        expect(provider.decisionRequests.length).toBeGreaterThan(0)
        expect(review()?.state).toBe("landed")
        const projection = db
          .query<{ bucket: string; plan_state: string }, [string]>(
            "SELECT bucket,plan_state FROM task_schedule WHERE task_id=?",
          )
          .get(taskID!)
        expect(projection?.plan_state).toBe(p.state)
        if (supported) {
          expect(projection?.bucket).toBe("integrated")
          expect(completed("retry-cleanup")?.sessionID).toBe(owner.id)
          expect(cleanups.length).toBeGreaterThan(0)
          expect(cleanups.every((row) => row.state === "completed")).toBe(true)
          expect(
            (await client.worktree.list({ projectID: owner.projectID })).filter(
              (w) => w.directory !== fixture.root,
            ),
          ).toHaveLength(0)
        }
        console.info(
          JSON.stringify({
            taskID,
            planID: p.id,
            phases,
            checks,
            cleanup: cleanups,
            inventoryHTTP: inventory.status,
            blocker: blocker.reason,
            owner: owner.id,
            blockerRecipient: blockedNotice.session_id,
            projection,
            terminal: p.state,
            commit: p.artifact,
            events: transitions,
          }),
        )
      } catch (error) {
        throw new Error(
          JSON.stringify({
            plan: plan(),
            review: review(),
            workerTurns,
            auditTurns,
            tools: provider.toolExecutions.map((e) => [
              e.callID,
              e.tool,
              e.status,
              (e.error ?? e.content)?.slice(-350),
            ]),
            outbox: db
              .query(
                "SELECT state,resume,json_extract(payload,'$.status') AS status FROM runner_outbox",
              )
              .all(),
            phases: db.query("SELECT * FROM fixture_phases").all(),
            cleanupEffects: db
              .query(
                "SELECT state, json_extract(receipt,'$.error') AS reason, json_extract(receipt,'$.lastObservation.error') AS latest FROM runner_effects WHERE kind='worktree-remove'",
              )
              .all(),
            cleanupReason: plan()?.reason,
            failure: String(error),
          }),
          { cause: error },
        )
      } finally {
        pause.settle(finished)
      }
    },
    async (request, forward) => {
      if (request.method === "POST" && new URL(request.url).pathname.endsWith("/synthetic")) {
        const payload = await request.clone().json()
        if (!interruptedNotice && payload.metadata?.lazersStatus === "integration-review")
          interruptedNotice = payload.id
        if (interruptedNotice && payload.id === interruptedNotice) {
          reviewSends.push(payload.id)
          if (reviewSends.length === 1) return new Response(null, { status: 503 })
          if (reviewSends.length === 2) {
            const admitted = await forward()
            expect(admitted.ok).toBe(true)
            await admitted.body?.cancel()
            return new Response(null, { status: 503 })
          }
        }
      }
      if (interruptInventory && new URL(request.url).pathname === inventoryPath)
        return new Response(null, { status: 503 })
    },
    "sample",
    {
      setup: setupSkillMonorepo,
      worktreeCopyOnWrite: true,
    },
  )
})

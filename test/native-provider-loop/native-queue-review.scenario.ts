import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import type { ScriptedReply } from "./native-host.fixture.ts"
import { ArchitectContact } from "../../src/runner/architect-contact-rpc.ts"
import {
  PROJECT_RECONCILIATION_INTERVAL_MS as CADENCE,
  schedulerProjectKey,
  sharedScheduler,
} from "../../src/runner/scheduler-coordinator.ts"
import { withNativeServer } from "./native-server.fixture.ts"
import {
  codeModeCall,
  EXECUTE_TOOL,
  nativePlanInput,
  nativeTaskProposal,
  NATIVE_MODEL,
  PLAN_TOOL,
  resultOf,
  TASK_TOOL,
  waitFor,
} from "./native-scheduler-support.ts"

const COMMAND_TOOL = "lz-plan-command"
const done = { kind: "text", text: "Native turn complete." } as const

async function afterTick(key: string, wake: () => Promise<unknown>) {
  let started = false
  let finished = false
  const stop = sharedScheduler.watch(key, ({ status }) => {
    if (status === "draining") started = true
    if (started && status === "scheduled") finished = true
  })
  try {
    await wake()
    await waitFor(() => finished || undefined, "project reconciliation")
  } finally {
    stop()
  }
}

test("a queued native review follows a reassigned plan after restart without retiring other input", async () => {
  // Only the owned child uses this clock. Native timers and the scheduler's timer still run normally.
  const realNow = Date.now
  let offset = 0
  Date.now = () => realNow() + offset
  const beforeReview = new Map<string, () => Promise<void>>()
  try {
    await withNativeServer(
      async (client, fixture, lifecycle) => {
        const location = { directory: fixture.root }
        const openArchitect = () =>
          client.session.create({ location, agent: "architect", model: NATIVE_MODEL })
        const owner = await openArchitect()
        const successor = await openArchitect()
        const controller = await openArchitect()
        const key = schedulerProjectKey(
          `${fixture.dataDirectory}/tasks.sqlite`,
          fixture.root,
          owner.projectID,
        )
        const contact = client.rpc(ArchitectContact)
        const setContact = (state: "enabled" | "paused") => contact.set({ state }, { location })
        const inbox = (sessionID: string) => client.session.inbox.list({ sessionID })
        const transcript = async (sessionID: string) =>
          (await client.message.list({ sessionID, limit: 100 })).data
        const prompt = (sessionID: string, text: string) =>
          client.session.prompt({ sessionID, text })
        const idle = (sessionID: string) => client.experimental.session.wait({ sessionID })

        const call = (tool: string, input: unknown, id: string) =>
          ({ kind: "tool", name: EXECUTE_TOOL, input: codeModeCall(tool, input), id }) as const
        const proposal = (name: string) =>
          nativeTaskProposal({
            idempotencyKey: name,
            objective: `Create ${name}`,
            file: `${name}.txt`,
            verificationID: name,
            content: name,
          })
        const plan = (name: string, taskID: string) =>
          nativePlanInput({
            requestID: name,
            title: name,
            objective: name,
            taskIDs: [taskID],
            verificationID: name,
          })
        const receiptID = (tool: string, index: number, kind: "taskID" | "planID") => {
          const id = resultOf(fixture.provider, tool, index)[kind]
          if (!id) throw new Error(`Native ${tool} omitted ${kind}`)
          return id
        }
        const admission = [
          () => call(TASK_TOOL, proposal("prerequisite"), "submit-prerequisite"),
          () => call(TASK_TOOL, proposal("waiting"), "submit-waiting"),
          () =>
            call(
              PLAN_TOOL,
              { ...plan("prerequisite", receiptID(TASK_TOOL, 0, "taskID")), draft: true },
              "draft-prerequisite",
            ),
          () =>
            call(
              PLAN_TOOL,
              {
                ...plan("waiting", receiptID(TASK_TOOL, 1, "taskID")),
                afterPlans: [receiptID(PLAN_TOOL, 0, "planID")],
              },
              "admit-waiting",
            ),
        ]
        const nextPrimary = new Map<string, () => ScriptedReply | Promise<ScriptedReply>>()
        fixture.provider.respondWith((request) => {
          if (request.kind !== "primary") return done
          const scripted = nextPrimary.get(request.sessionID)
          if (scripted) {
            nextPrimary.delete(request.sessionID)
            return scripted()
          }
          return (request.sessionID === owner.id ? admission.shift()?.() : undefined) ?? done
        })

        // Reproduce an ordinary idle-to-busy race: the runtime has selected the idle
        // recipient; a real prompt reaches OpenCode before the queued review does.
        function parkReview(sessionID: string) {
          const gate = fixture.provider.deferReply()
          beforeReview.set(sessionID, async () => {
            nextPrimary.set(sessionID, () => gate.promise)
            await prompt(sessionID, "A turn in progress when review arrives.")
            await waitFor(() => !nextPrimary.has(sessionID) || undefined, "in-flight native turn")
          })
          return () => gate.settle(done)
        }

        await setContact("paused")
        await prompt(owner.id, "Submit a plan waiting on a draft prerequisite.")
        await idle(owner.id)
        const planID = receiptID(PLAN_TOOL, 1, "planID")
        const reassign = async (targetSessionID: string) => {
          const requestID = `reassign-${targetSessionID}`
          const occurrence = fixture.provider.toolExecutions.filter(
            ({ tool }) => tool === COMMAND_TOOL,
          ).length
          nextPrimary.set(controller.id, () =>
            call(
              COMMAND_TOOL,
              {
                requestID,
                action: "reassign",
                planID,
                targetSessionID,
                reason: "Continue review in the new recipient session.",
              },
              requestID,
            ),
          )
          await prompt(controller.id, "Reassign the waiting plan.")
          await idle(controller.id)
          expect(resultOf(fixture.provider, COMMAND_TOOL, occurrence)).toMatchObject({
            status: "reassigned",
          })
        }
        const nativeReview = async (sessionID: string) =>
          (await inbox(sessionID)).find(
            (entry) =>
              entry.type === "synthetic" && entry.payload.metadata?.lazersStatus === "queue-review",
          )
        const binding = (sessionID: string, id: string) => ({
          id,
          type: "synthetic",
          delivery: "queue",
          payload: {
            metadata: {
              lazersKind: "runner-outcome",
              lazersProjectID: owner.projectID,
              lazersProjectDirectory: fixture.root,
              lazersPlanID: planID,
              lazersMessageID: id,
              lazersSessionID: sessionID,
              lazersStatus: "queue-review",
              lazersOutboxID: expect.any(String),
              lazersVersion: expect.any(Number),
            },
          },
        })
        parkReview(owner.id)
        await afterTick(key, () => setContact("enabled"))
        const first = await waitFor(
          () => nativeReview(owner.id),
          "predecessor review in native inbox",
        )
        expect(first).toMatchObject(binding(owner.id, first.id))

        await reassign(successor.id)
        await setContact("paused")
        await afterTick(key, () => setContact("enabled"))
        expect(await inbox(successor.id)).toEqual([])
        expect(await nativeReview(owner.id)).toEqual(first)

        await setContact("paused")
        offset += CADENCE
        await lifecycle.restart()
        await afterTick(key, () => client.agent.list({ location }))
        expect(await contact.get({}, { location })).toMatchObject({ state: "paused" })
        expect(await inbox(successor.id)).toEqual([])

        await prompt(successor.id, "Ready to review the reassigned plan.")
        await idle(successor.id)
        const releaseSuccessor = parkReview(successor.id)
        await afterTick(key, () => setContact("enabled"))
        const replacement = await waitFor(
          () => nativeReview(successor.id),
          "replacement review in native inbox",
        )
        expect(replacement).toMatchObject(binding(successor.id, replacement.id))
        expect(replacement.id).not.toBe(first.id)

        await setContact("paused")
        offset += CADENCE
        await afterTick(key, () => setContact("enabled"))
        expect(await inbox(successor.id)).toEqual([replacement])

        // The host can consume the first item during native restart recovery.
        // Transfer again while its replacement is known to be queued behind a
        // live turn, so retirement must cancel that exact item, not observe it gone.
        const foreign = await client.session.prompt({
          sessionID: successor.id,
          text: "Unrelated user input",
          delivery: "queue",
        })
        expect(await inbox(successor.id)).toEqual([replacement, foreign])
        await setContact("paused")
        await reassign(controller.id)
        const releaseController = parkReview(controller.id)
        const beforeTransfer = fixture.requests.length
        await afterTick(key, () => setContact("enabled"))
        const finalReview = await waitFor(
          () => nativeReview(controller.id),
          "review in the final recipient's native inbox",
        )
        expect(finalReview).toMatchObject(binding(controller.id, finalReview.id))
        expect(finalReview.id).not.toBe(replacement.id)
        const cancellations = fixture.requests.filter(
          ({ method, path }, index) =>
            index >= beforeTransfer && method === "DELETE" && path.includes("/inbox/"),
        )
        expect(cancellations.map(({ path }) => path)).toEqual([
          `/api/session/${successor.id}/inbox/${replacement.id}`,
        ])
        expect(await inbox(successor.id)).toEqual([foreign])
        releaseSuccessor()
        await idle(successor.id)
        const successorMessages = await transcript(successor.id)
        expect(successorMessages.some((message) => message.id === replacement.id)).toBe(false)
        expect(successorMessages.find((message) => message.id === foreign.id)).toMatchObject({
          id: foreign.id,
          type: "user",
          text: "Unrelated user input",
        })

        releaseController()
        await idle(controller.id)
        const delivered = (await transcript(controller.id)).filter(
          (message) =>
            message.type === "synthetic" && message.metadata?.lazersStatus === "queue-review",
        )
        expect(delivered).toHaveLength(1)
        expect(delivered[0]).toMatchObject({
          id: finalReview.id,
          metadata: finalReview.type === "synthetic" ? finalReview.payload.metadata : undefined,
          text: expect.stringContaining(planID),
        })
        expect(await inbox(controller.id)).toEqual([])
        expect(fixture.provider.requests.filter(({ agent }) => agent === "implementor")).toEqual([])

        await setContact("paused")
        const cancelledRequest = "cancel-unused-draft"
        const replan = [
          () => call(TASK_TOOL, proposal("replanned"), "submit-replanned-task"),
          () =>
            call(
              PLAN_TOOL,
              { ...plan("unused-draft", receiptID(TASK_TOOL, 2, "taskID")), draft: true },
              "submit-unused-draft",
            ),
          () =>
            call(
              COMMAND_TOOL,
              {
                requestID: cancelledRequest,
                action: "cancel",
                planID: receiptID(PLAN_TOOL, 2, "planID"),
                reason: "The draft was superseded before dispatch.",
              },
              cancelledRequest,
            ),
          () =>
            call(
              PLAN_TOOL,
              { ...plan("replacement-draft", receiptID(TASK_TOOL, 2, "taskID")), draft: true },
              "submit-replacement-draft",
            ),
        ]
        fixture.provider.respondWith((request) =>
          request.kind === "primary" && request.sessionID === controller.id
            ? (replan.shift()?.() ?? done)
            : done,
        )
        await prompt(controller.id, "Cancel the unused draft and immediately replan its task.")
        await idle(controller.id)
        const oldPlan = receiptID(PLAN_TOOL, 2, "planID")
        const replacementPlan = receiptID(PLAN_TOOL, 3, "planID")
        using db = new Database(`${fixture.dataDirectory}/tasks.sqlite`, { readonly: true })
        expect(db.query("SELECT state FROM runner_plans WHERE id=?").get(oldPlan)).toEqual({
          state: "cancelled",
        })
        expect(
          db
            .query("SELECT plan_id FROM runner_nodes WHERE task_id=?")
            .all(receiptID(TASK_TOOL, 2, "taskID")),
        ).toEqual([{ plan_id: replacementPlan }])
        expect(fixture.provider.requests.filter(({ agent }) => agent === "implementor")).toEqual([])
      },
      async (request) => {
        if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/synthetic"))
          return
        const body = await request.clone().json()
        if (body.metadata?.lazersStatus !== "queue-review") return
        const sessionID = body.metadata.lazersSessionID
        const park = beforeReview.get(sessionID)
        beforeReview.delete(sessionID)
        await park?.()
      },
    )
  } finally {
    Date.now = realNow
  }
})

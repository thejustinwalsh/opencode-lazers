import { expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { lifecycleMachines, type TaskPhase } from "./lifecycle-machines.ts"
import { stageReview } from "./integration-review/store.ts"
import {
  architectBacklog,
  deliverPendingOutcomes,
  fixture,
  reopenRuntime,
  useRuntimeFixtureCleanup,
} from "./runtime.fixture.ts"
import { taskPhase } from "./task-phase.ts"

useRuntimeFixtureCleanup()

const actor = {
  available: null,
  assigned: "worker",
  implementation: "worker",
  checks: "worker",
  combinedChecks: null,
  verification: null,
  cleanup: null,
  auditAssigned: "auditor",
  audit: "auditor",
  settling: "auditor",
  retiring: "auditor",
  auditWaiting: "architect",
  decision: "architect",
} satisfies Record<TaskPhase, string | null>

for (const [source, state] of Object.entries(lifecycleMachines.taskPhase.config.states!) as [
  TaskPhase,
  { on: Record<TaskPhase, string> },
][]) {
  test(`restart and failed outcome delivery on each persisted edge from ${source}`, async () => {
    const f = fixture({ startOnly: true })
    async function restart(active: ReturnType<typeof reopenRuntime>) {
      await active.runtime.stop()
      const previous = active.store.read((db) => db)
      active.store.repository.close()
      f.repository.close()
      const next = reopenRuntime(f)
      expect(next.store.read((db) => db)).not.toBe(previous)
      return next
    }
    const { emit } = architectBacklog(f, 0)
    const cases = Object.keys(state.on).map((name) => {
      const target = name as TaskPhase
      const task = f.createTask(source + "-" + target)
      const planID = f.store.submit(f.inputFor([task], { requestID: task.id }), "owner").planID
      const architect = "architect-" + task.id
      f.sessions.set(architect, { ...f.sessions.get("owner")!, id: architect, messages: [] })
      const review = stageReview(
        f.store,
        {
          planID,
          scope: "task",
          taskID: task.id,
          taskIDs: [task.id],
          artifact: f.base,
          baselineHead: f.base,
          candidateHead: f.base,
          targetBranch: "main",
          targetID: null,
          checks: [],
          participants: [],
          architectSessionID: architect,
          reason: "Boundary review",
        },
        1,
      ).review
      function binding(phase: TaskPhase) {
        const role = actor[phase]
        return {
          operation_id:
            phase === "available"
              ? null
              : role === "auditor" || role === "architect"
                ? review.id
                : task.id,
          session_id: role === "architect" ? architect : role ? role + "-" + task.id : null,
        }
      }
      const initial = binding(source)
      f.store.atomic((db) =>
        db
          .query(
            "UPDATE runner_task_phases SET phase=?, operation_id=?,session_id=? WHERE task_id=?",
          )
          .run(source, initial.operation_id, initial.session_id, task.id),
      )
      const write = (db: Database) => {
        const next = binding(target)
        db.query(
          "UPDATE runner_task_phases SET phase=lz_runner_transition('taskPhase',phase,?),operation_id=?,session_id=? WHERE task_id=?",
        ).run(target, next.operation_id, next.session_id, task.id)
        emit(planID, { status: "task-accepted", taskID: task.id, artifact: f.base })
        if (actor[target] === "architect") {
          const state = target === "decision" ? "reported" : "stopped"
          db.query("UPDATE runner_integration_reviews SET state=? WHERE id=?").run(state, review.id)
          emit(planID, {
            status: "integration-review",
            reviewID: review.id,
            state,
            round: 0,
            taskID: task.id,
          })
        }
      }
      return { target, taskID: task.id, planID, architect, binding, write }
    })
    const transition = (db: Database) => {
      for (const edge of cases) edge.write(db)
    }
    expect(() =>
      f.store.atomic((db) => {
        transition(db)
        throw new Error("power loss before commit")
      }),
    ).toThrow("power loss before commit")
    const before = await restart(f)
    for (const edge of cases)
      expect(before.store.read((db) => taskPhase(db, edge.taskID))).toMatchObject({
        phase: source,
        ...edge.binding(source),
      })
    expect(before.store.outboxForDelivery()).toHaveLength(0)
    f.store.atomic(transition)
    const after = await restart(before)
    for (const edge of cases)
      expect(after.store.read((db) => taskPhase(db, edge.taskID))).toMatchObject({
        phase: edge.target,
        ...edge.binding(edge.target),
      })

    const admitted = f.host.notify
    f.host.notify = async () => {
      throw new Error("offline before admission")
    }
    await deliverPendingOutcomes(after)
    const pending = after.store.outboxForDelivery()
    const recipients = cases.flatMap((edge) =>
      edge.target === "available"
        ? ["owner"]
        : actor[edge.target] === "architect"
          ? [edge.architect]
          : [],
    )
    expect(pending.map((row) => row.session_id).sort()).toEqual(recipients.toSorted())
    expect(f.notifications).toHaveLength(0)

    const inbox = f.host.outcomeInbox!
    const uncertain = new Set<string>()
    f.host.outcomeInbox = (id) => {
      if (uncertain.has(id)) throw new Error("host unavailable after admission")
      return inbox(id)
    }
    f.host.notify = async (input) => {
      await admitted(input)
      uncertain.add(input.sessionID)
      throw new Error("lost acknowledgement")
    }
    await deliverPendingOutcomes(after)
    expect(after.store.outboxForDelivery().map((row) => row.message_id)).toEqual(
      pending.map((row) => row.message_id),
    )
    for (const edge of cases.filter((edge) => edge.target === "decision")) {
      const entries = f.inbox.get(edge.architect) ?? []
      for (const entry of entries)
        f.sessions
          .get(edge.architect)!
          .messages.push({ id: entry.id, type: "synthetic", text: "", metadata: entry.metadata })
      f.inbox.delete(edge.architect)
    }
    const recovered = await restart(after)
    f.host.notify = admitted
    f.host.outcomeInbox = inbox
    await deliverPendingOutcomes(recovered)
    await deliverPendingOutcomes(recovered)
    expect(recovered.store.outboxForDelivery()).toHaveLength(0)
    for (const row of pending) {
      expect(recovered.store.outboxRowByID(row.id)?.state).toBe("delivered")
      expect(
        f.notifications.filter((sent) => sent.id === row.message_id).map((sent) => sent.sessionID),
      ).toEqual([row.session_id])
    }
    expect(f.notifications).toHaveLength(pending.length)
  })
}

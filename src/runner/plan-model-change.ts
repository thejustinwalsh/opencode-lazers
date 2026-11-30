import { existsSync } from "node:fs"
import { fingerprint } from "../identity.ts"
import { attemptModel } from "./attempt-model.ts"
import { changeModelEffect } from "./model-change-effect.ts"
import { sameModelSnapshot } from "./model-route.ts"
import { ModelPolicy, PlanInput, type CommandInput } from "./schema.ts"
import type { RuntimeCore } from "./runtime-core.ts"
import type { PlanRow } from "./store.ts"
import type { ContinuationPreparation } from "./continuation-preparation.ts"
import type { ArchitectOwnership } from "./architect-ownership.ts"

export async function changePlanModel(
  core: RuntimeCore,
  command: CommandInput,
  caller: string,
  plan: PlanRow,
  validArchitect: ArchitectOwnership["validArchitect"],
  prepare: ContinuationPreparation["prepareResumeContinuation"],
) {
  const { store, host } = core
  const model = ModelPolicy.parse(command.model)
  const expected = ModelPolicy.parse(command.expectedModel)
  if (sameModelSnapshot(model, expected))
    throw new Error("Choose a different explicitly authorized route")
  const request = { command, caller }
  if (!command.taskID) {
    return store.command(command.requestID, request, (db) => {
      const current = store.plan(plan.id)!
      if (current.version !== plan.version)
        throw new Error("Plan changed; inspect before changing its route")
      if (
        store
          .attempts(plan.id)
          .some((attempt) => ["preparing", "running", "verifying"].includes(attempt.state)) ||
        store.effects(plan.id).some((effect) => ["intended", "uncertain"].includes(effect.state)) ||
        store.activeAdoptions(plan.id).length
      )
        throw new Error("Plan model changes require stopped work and settled effects")
      if (!plan.model || !sameModelSnapshot(ModelPolicy.parse(JSON.parse(plan.model)), expected))
        throw new Error("Expected model does not match the plan's current admission snapshot")
      const original = PlanInput.parse(JSON.parse(plan.body))
      store.revisePlan(plan, { ...original, workerModel: model }, "PLAN_MODEL_CHANGED", {
        caller,
        reason: command.reason,
        from: expected,
        to: model,
        previousSelection: original.workerModel ? "explicit-plan-selection" : "admission-snapshot",
        previousWorkerModel: original.workerModel ?? null,
        affects: "future-dispatch-only",
      })
      db.query("UPDATE runner_plans SET model=? WHERE id=?").run(JSON.stringify(model), plan.id)
      return { status: "plan-model-changed", version: store.plan(plan.id)!.version }
    })
  }
  const attempt = store
    .attempts(plan.id)
    .findLast((candidate) => candidate.task_id === command.taskID)
  if (!attempt || attempt.id !== command.attemptID)
    throw new Error("Model change requires the exact latest retained attempt")
  const pending = store
    .effects(plan.id)
    .find(
      (effect) =>
        effect.kind === "model-switch" &&
        effect.attempt_id === attempt.id &&
        JSON.stringify(JSON.parse(effect.payload).request) === JSON.stringify(request),
    )
  if (!sameModelSnapshot(attemptModel(store, attempt), expected))
    throw new Error("Expected model does not match the retained attempt's current route")
  const owner = await host.session(caller)
  if (!pending) await prepare(plan, { ...command, action: "resume" }, caller, owner, command.taskID)
  const worker = await host.session(attempt.session_id, { messages: true })
  const inputID = pending ? JSON.parse(pending.payload).inputID : worker?.turn?.inputID
  if (!inputID) throw new Error("Retained model change requires its exact terminal input")
  const confirm = async () => {
    const currentOwner = await host.session(caller)
    const current = store.plan(plan.id)
    const latest = store
      .attempts(plan.id)
      .findLast((candidate) => candidate.task_id === command.taskID)
    const node = store.node(plan.id, attempt.task_id)
    if (
      !validArchitect(currentOwner) ||
      current?.owner !== caller ||
      current.state !== "blocked" ||
      current.revision !== plan.revision ||
      latest?.id !== attempt.id ||
      latest.policy !== attempt.policy ||
      latest.message_id !== attempt.message_id ||
      latest.workspace !== attempt.workspace ||
      latest.session_id !== attempt.session_id ||
      latest.state === "cancelled" ||
      node?.state === "cancelled" ||
      JSON.parse(attempt.policy).workspaceMode !== "isolated" ||
      !existsSync(attempt.workspace) ||
      store.activeAdoptions(plan.id).length
    )
      throw new Error("Retained model change ownership, stopped state or assignment changed")
  }
  return changeModelEffect(core, {
    requestID: command.requestID,
    request,
    planID: plan.id,
    taskID: attempt.task_id,
    switch: {
      sessionID: attempt.session_id,
      projectID: core.projectID,
      directory: attempt.workspace,
      owner: { kind: "attempt", id: attempt.id },
      inputID,
      from: expected,
      to: model,
    },
    evidence: { caller, reason: command.reason, policy: fingerprint(attempt.policy) },
    confirm,
    commit: () => {
      store.atomic((db) =>
        db.query("UPDATE runner_plans SET version=version+1 WHERE id=?").run(plan.id),
      )
      return {
        status: "retained-model-changed",
        attemptID: attempt.id,
        sessionID: attempt.session_id,
        workspace: attempt.workspace,
      }
    },
  })
}

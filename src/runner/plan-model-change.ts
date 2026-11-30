import { existsSync } from "node:fs"
import { fingerprint } from "../identity.ts"
import { attemptModel } from "./attempt-model.ts"
import { attemptWorkerAgent } from "./worker-agent.ts"
import { planWorkNodes } from "./task-cancel.ts"
import { changeModelEffect } from "./model-change-effect.ts"
import { sameModelSnapshot } from "./model-route.ts"
import { ModelPolicy, PlanInput, type CommandInput } from "./schema.ts"
import type { RuntimeCore } from "./runtime-core.ts"
import type { AttemptRow, PlanRow } from "./store.ts"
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
      const original = PlanInput.parse(JSON.parse(plan.body))
      const priorModel = plan.model
        ? ModelPolicy.parse(JSON.parse(plan.model))
        : original.workerModel
      if (!priorModel || !sameModelSnapshot(priorModel, expected))
        throw new Error("Expected model does not match the plan's current admission snapshot")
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
  const agentID = attemptWorkerAgent(attempt.policy)
  if (!agentID) throw new Error("Model change requires the attempt's recorded native agent")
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
  if (!pending) {
    const prepared = await prepare(
      plan,
      { ...command, action: "resume" },
      caller,
      owner,
      command.taskID,
    )
    if (!prepared.terminalContinuation)
      throw new Error("Model change requires an exact stopped native worker continuation")
  }
  const repair = store.latestRetainedRepair<{
    attemptID: string
    operationID: string
    route: unknown
  }>(plan.id, attempt.task_id)
  const repairBinding =
    repair?.attemptID === attempt.id
      ? { operationID: repair.operationID, route: repair.route }
      : undefined
  const worker = await host.session(attempt.session_id, { messages: true })
  const inputID = pending ? JSON.parse(pending.payload).inputID : worker?.turn?.inputID
  if (!inputID) throw new Error("Retained model change requires its exact terminal input")
  const nodeState = store.node(plan.id, attempt.task_id)?.state
  const taskRevision = store.repository.get(attempt.task_id)?.revision
  const confirm = async () => {
    const currentOwner = await host.session(caller)
    const current = store.plan(plan.id)
    if (
      !validArchitect(currentOwner) ||
      current?.owner !== caller ||
      current.state !== "blocked" ||
      current.revision !== plan.revision
    )
      throw new Error("Retained model change ownership, stopped state or assignment changed")
    assertRetainedAssignment(core, attempt, nodeState, taskRevision)
    const currentRepair = store.latestRetainedRepair<{ operationID: string; route: unknown }>(
      plan.id,
      attempt.task_id,
    )
    if (
      repairBinding &&
      (currentRepair?.operationID !== repairBinding.operationID ||
        JSON.stringify(currentRepair.route) !== JSON.stringify(repairBinding.route))
    )
      throw new Error("Retained repair changed during the explicit route switch")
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
      owner: { kind: "attempt", id: attempt.id, agentID },
      inputID,
      from: expected,
      to: model,
    },
    evidence: {
      caller,
      reason: command.reason,
      policy: fingerprint(attempt.policy),
      planRevision: plan.revision,
      attemptState: attempt.state,
      nodeState,
      taskRevision,
      messageID: attempt.message_id,
      ...(repairBinding ? { repair: repairBinding } : {}),
    },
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

function assertRetainedAssignment(
  core: RuntimeCore,
  attempt: AttemptRow,
  nodeState: string | undefined,
  taskRevision: number | undefined,
) {
  const { store } = core
  const latest = store
    .attempts(attempt.plan_id)
    .findLast((candidate) => candidate.task_id === attempt.task_id)
  const same = (["id", "policy", "message_id", "workspace", "session_id", "state"] as const).every(
    (key) => latest?.[key] === attempt[key],
  )
  const workNode = planWorkNodes(store, attempt.plan_id).find(
    (node) => node.task_id === attempt.task_id,
  )
  if (
    !same ||
    workNode?.state === "cancelled" ||
    store.node(attempt.plan_id, attempt.task_id)?.state !== nodeState ||
    store.repository.get(attempt.task_id)?.revision !== taskRevision ||
    store.repository.taskDisposition(attempt.task_id) ||
    JSON.parse(attempt.policy).workspaceMode !== "isolated" ||
    !existsSync(attempt.workspace) ||
    store.activeAdoptions(attempt.plan_id).length
  )
    throw new Error("Retained model change task, isolated assignment or reservation changed")
}

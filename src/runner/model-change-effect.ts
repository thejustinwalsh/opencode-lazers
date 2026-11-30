import { fingerprint } from "../identity.ts"
import { assertModelSwitchSession } from "./owned-model-switch.ts"
import { sameNativeModel } from "./model-route.ts"
import { errorText } from "./runtime-helpers.ts"
import type { OwnedModelSwitch } from "./host.ts"
import type { RuntimeCore } from "./runtime-core.ts"

export type ModelChangeEffectInput = {
  requestID: string
  request: unknown
  planID: string
  taskID: string | null
  switch: OwnedModelSwitch
  evidence: unknown
  confirm(): Promise<void>
  commit(): unknown
}

/**
 * A command-owned native effect in the existing journal. Exact replay observes an unfinished
 * switch; it never sends it twice. A failed acknowledgement is settled by target readback.
 */
export async function changeModelEffect(core: RuntimeCore, input: ModelChangeEffectInput) {
  const { store, host } = core
  if (!host.switchModel) throw new Error("The native host has no supported owned model switch")
  const id = fingerprint({ modelChange: input.requestID, request: input.request })
  const payload = JSON.stringify({
    ...input.switch,
    // Keep unfinished receipts replayable: attempt evidence already binds the recorded policy.
    owner: { kind: input.switch.owner.kind, id: input.switch.owner.id },
    evidence: input.evidence,
    request: input.request,
  })
  const prior = store.effects(input.planID).find((effect) => effect.id === id)
  await input.confirm()
  if (!prior) {
    const before = assertModelSwitchSession(
      await host.session(input.switch.sessionID, { messages: true }),
      input.switch,
    )
    if (!sameNativeModel(before.model, input.switch.from))
      throw new Error("Expected model does not match the owned native session")
  } else if (prior.payload !== payload)
    throw new Error("Model change bindings changed; inspect the unfinished effect")
  const send = store.atomic((db) => {
    const existing = db
      .query<{ id: string }, [string]>("SELECT id FROM runner_effects WHERE id=? LIMIT 1")
      .get(id)
    if (existing) return false
    if (
      store.effects(input.planID).some((effect) => ["intended", "uncertain"].includes(effect.state))
    )
      throw new Error("Reconcile unfinished effects before changing a model")
    db.query("INSERT INTO runner_effects VALUES(?,?,?,?,?,'intended',?,NULL,?)").run(
      id,
      input.planID,
      input.taskID,
      input.switch.owner.kind === "attempt" ? input.switch.owner.id : null,
      "model-switch",
      payload,
      0,
    )
    store.record(input.planID, input.taskID, "MODEL_CHANGE_INTENDED", {
      effectID: id,
      ...JSON.parse(payload),
    })
    return true
  })
  let problem: unknown
  if (send) {
    try {
      await host.switchModel({ ...input.switch, confirm: input.confirm })
    } catch (error) {
      problem = error
    }
  }
  try {
    const after = assertModelSwitchSession(
      await host.session(input.switch.sessionID, { messages: true }),
      input.switch,
    )
    if (!sameNativeModel(after.model, input.switch.to))
      throw new Error("Target route not observed; exact replay reconciles without resending")
    await input.confirm()
    return store.command(input.requestID, input.request, (db) => {
      const result = input.commit()
      db.query(
        "UPDATE runner_effects SET state=lz_runner_transition('effect',state,'completed'),receipt=? WHERE id=? AND state IN ('intended','uncertain')",
      ).run(
        JSON.stringify({
          model: after.model,
          inputID: after.turn?.inputID,
          reconciled: problem !== undefined || !send,
        }),
        id,
      )
      store.record(input.planID, input.taskID, "MODEL_CHANGED", {
        effectID: id,
        ...JSON.parse(payload),
        acknowledged: problem === undefined && send,
      })
      return result
    })
  } catch (error) {
    store.atomic((db) => {
      db.query(
        "UPDATE runner_effects SET state=lz_runner_transition('effect',state,'uncertain'),receipt=? WHERE id=? AND state IN ('intended','uncertain')",
      ).run(
        JSON.stringify({
          error: errorText(error),
          nativeError: problem === undefined ? null : errorText(problem),
        }),
        id,
      )
    })
    return {
      status: "model-change-uncertain",
      effectID: id,
      guidance:
        "Inspect native ownership/activity, then replay the exact request to reconcile; no input was prompted.",
    }
  }
}

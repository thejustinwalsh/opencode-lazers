import { existsSync } from "node:fs"
import { changeModelEffect } from "../model-change-effect.ts"
import { sameModelSnapshot } from "../model-route.ts"
import type { RuntimeCore } from "../runtime-core.ts"
import type { IntegrationReviewInput } from "./contract.ts"
import { IntegrationReviewStore, reviseReview } from "./store.ts"
import type { HostSession } from "../host.ts"

export async function changeReviewModel(
  core: RuntimeCore,
  input: Extract<IntegrationReviewInput, { action: "change-model" }>,
  caller: string,
  validArchitect: (session: HostSession | null | undefined) => boolean,
) {
  const reviews = new IntegrationReviewStore(core.store.repository)
  const review = reviews.get(input.reviewID)
  if (
    !review ||
    review.state !== "stopped" ||
    !review.sessionID ||
    !review.workspace ||
    !review.model ||
    !existsSync(review.workspace)
  )
    throw new Error(
      "Model change requires the same stopped review, native session and retained workspace",
    )
  if (
    !sameModelSnapshot(review.model, input.expectedModel) ||
    sameModelSnapshot(input.expectedModel, input.model)
  )
    throw new Error("Expected model must match the stopped review and differ from its replacement")
  const request = { integrationReview: input, caller }
  const pending = core.store
    .effects(review.planID)
    .find(
      (effect) =>
        effect.kind === "model-switch" &&
        JSON.stringify(JSON.parse(effect.payload).request) === JSON.stringify(request),
    )
  const session = await core.host.session(review.sessionID, { messages: true })
  const inputID = pending ? JSON.parse(pending.payload).inputID : session?.turn?.inputID
  if (!inputID) throw new Error("Stopped review has no terminal native input to bind")
  const confirm = async () => {
    const owner = await core.host.session(caller)
    const current = reviews.get(review.id)
    const plan = core.store.plan(review.planID)
    if (
      !validArchitect(owner) ||
      current?.state !== "stopped" ||
      current.version !== review.version ||
      current.sessionID !== review.sessionID ||
      current.workspace !== review.workspace ||
      !plan ||
      ["cancelled", "cancelling", "integrated", "cleaning"].includes(plan.state)
    )
      throw new Error("Review model change ownership, stopped state or candidate changed")
  }
  return changeModelEffect(core, {
    requestID: input.requestID,
    request,
    planID: review.planID,
    taskID: review.taskID,
    switch: {
      sessionID: review.sessionID,
      projectID: core.projectID,
      directory: review.workspace,
      owner: { kind: "review", id: review.id },
      inputID,
      from: input.expectedModel,
      to: input.model,
    },
    evidence: { caller, reason: input.reason, round: review.round },
    confirm,
    commit: () => {
      reviseReview(
        core.store,
        review.id,
        { actor: caller, event: "model-changed", now: core.now() },
        (current) => {
          if (current.version !== review.version || current.state !== "stopped")
            throw new Error("Review changed before model switch could settle")
          return { model: input.model }
        },
      )
      return { reviewID: review.id, status: "review-model-changed" }
    },
  })
}

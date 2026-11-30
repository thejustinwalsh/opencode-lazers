import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { Session } from "@opencode/schema/session"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import {
  workerHasBackgroundWork,
  type HostSession,
  type OwnedModelSwitch,
  type RunnerHost,
} from "./host.ts"
import { sameNativeModel } from "./model-route.ts"
import { isWorkerAgent } from "./worker-agent.ts"

/** Both delivery and reconciliation require the same positively idle, owned native session. */
export function assertModelSwitchSession(session: HostSession | null, input: OwnedModelSwitch) {
  const key = input.owner.kind === "attempt" ? "lazersAttemptID" : "lazersIntegrationReviewID"
  if (
    !session ||
    session.id !== input.sessionID ||
    session.projectID !== input.projectID ||
    session.directory !== input.directory ||
    session.archived ||
    session.turn?.inputID !== input.inputID ||
    session.metadata?.[key] !== input.owner.id ||
    (input.owner.kind === "review" ? session.agent !== "auditor" : !isWorkerAgent(session.agent))
  )
    throw new Error("Model change requires the exact owned native worker session and workspace")
  if (
    session.busy ||
    session.pendingInput !== false ||
    session.pendingPermissions !== 0 ||
    session.pendingForms !== 0 ||
    session.observationUnstable ||
    workerHasBackgroundWork(session)
  )
    throw new Error(
      "Model change requires quiescence: no busy, pending, approval or background work",
    )
  return session
}

/** Pinned public 2.4.2 switchModel: { sessionID, model }; no inference or route substitution. */
export async function switchOwnedNativeModel(
  ctx: Plugin.Context,
  host: RunnerHost,
  input: OwnedModelSwitch & { confirm(): Promise<void> },
) {
  await input.confirm()
  const before = assertModelSwitchSession(
    await host.session(input.sessionID, { messages: true }),
    input,
  )
  if (!sameNativeModel(before.model, input.from))
    throw new Error("Native model changed before explicit model switch")
  await input.confirm()
  await Effect.runPromise(
    ctx.session.switchModel({
      sessionID: Session.ID.make(input.sessionID),
      model: {
        providerID: Provider.ID.make(input.to.providerID),
        id: Model.ID.make(input.to.id),
        ...(input.to.variant === undefined
          ? {}
          : { variant: Model.VariantID.make(input.to.variant) }),
      },
    }),
  )
  const after = assertModelSwitchSession(
    await host.session(input.sessionID, { messages: true }),
    input,
  )
  if (!sameNativeModel(after.model, input.to))
    throw new Error("Native model switch needs reconciliation: target route was not observed")
}

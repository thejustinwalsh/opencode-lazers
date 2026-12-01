import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { timedRpc } from "../diagnostics/stall-probe.ts"
import { authorizeModels } from "../models/server.ts"
import { Gambits } from "./contract.ts"
import type { GambitService } from "./service.ts"

type GambitRpcContext = Pick<
  Plugin.Context,
  "agent" | "integration" | "location" | "model" | "permission" | "rpc" | "session" | "storage"
>

const ACTIONS = {
  read: "lz-read-gambits",
  initialize: "lz-initialize-gambits",
  retry: "lz-retry-gambits",
  review: "lz-review-gambits",
  configure: "lz-configure-gambits",
} as const

export function registerGambits(
  ctx: GambitRpcContext,
  service: GambitService,
  projectID: string,
  projectDirectory: string,
) {
  const authorize = async (
    sessionID: string,
    action: (typeof ACTIONS)[keyof typeof ACTIONS],
    writable = false,
    signal?: AbortSignal,
  ) => {
    const session = await authorizeModels(
      ctx,
      sessionID,
      projectID,
      action,
      [projectDirectory],
      AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(30_000)]),
      { reading: !writable },
    )
    if (writable && String(session.agent) !== "architect")
      throw new Error("Gambit controls require a live Architect session in this project.")
    return session
  }
  return timedRpc(ctx.rpc).register(Gambits, {
    read: (input) =>
      Effect.promise(async () => {
        await authorize(input.sessionID, ACTIONS.read)
        return service.read()
      }),
    initialize: (input) =>
      Effect.promise(async (signal) => {
        await authorize(input.sessionID, ACTIONS.initialize, true, signal)
        return service.initialize({ sessionID: input.sessionID, signal })
      }),
    retry: (input) =>
      Effect.promise(async () => {
        await authorize(input.sessionID, ACTIONS.retry, true)
        return service.retry({ sessionID: input.sessionID })
      }),
    reviewNow: (input) =>
      Effect.promise(async (signal) => {
        await authorize(input.sessionID, ACTIONS.review, true, signal)
        return service.reviewNow({ sessionID: input.sessionID, signal })
      }),
    setReviewInterval: (input) =>
      Effect.promise(async () => {
        await authorize(input.sessionID, ACTIONS.configure, true)
        return service.setReviewInterval({
          sessionID: input.sessionID,
          interval: input.interval,
        })
      }),
    setDeliveryPolicy: (input) =>
      Effect.promise(async () => {
        await authorize(input.sessionID, ACTIONS.configure, true)
        return service.setDeliveryPolicy(input)
      }),
    attributeRegression: (input) =>
      Effect.promise(async () => {
        await authorize(input.sessionID, ACTIONS.configure, true)
        return service.attributeRegression(input)
      }),
  })
}

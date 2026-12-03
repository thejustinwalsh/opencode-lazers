import type { OpenCode } from "@opencode/sdk/effect"
import { Effect } from "effect"
import type { NativeInboxDependencies } from "../../src/runner/native.ts"
import type { RunnerHost, WorkerPlacementObservation } from "../../src/runner/host.ts"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { Session } from "@opencode/schema/session"
import assert from "node:assert/strict"

type EmbeddedHost = Effect.Success<ReturnType<typeof OpenCode.create>>
type Prepare = NonNullable<RunnerHost["prepareWorkerAgent"]>

/** The real pinned inbox and execution inventory, without an HTTP listener. */
export function embeddedPlacementDependencies(sdk: EmbeddedHost, version: string) {
  return {
    discover: async () => ({}),
    make: () => ({
      server: { info: async () => ({ pid: process.pid, version }) },
      session: {
        message: {
          get: (input: { sessionID: Session.ID; messageID: SessionMessage.ID }) =>
            Effect.runPromise(sdk.session.message.get(input)),
        },
        active: () => Effect.runPromise(sdk.session.active()),
        inbox: {
          list: ({ sessionID }: { sessionID: Session.ID }) =>
            Effect.runPromise(sdk.session.inbox.list({ sessionID })),
        },
      },
    }),
    processID: () => process.pid,
  } as unknown as NativeInboxDependencies
}

export function prepareEmbeddedWorker(sdk: EmbeddedHost, prepare: Prepare) {
  let previous: WorkerPlacementObservation | undefined
  return async (binding: Omit<Parameters<Prepare>[0], "placement"> & { sessionID: Session.ID }) => {
    const input = {
      ...binding,
      placement: {
        get previous() {
          return previous
        },
        claim() {
          if (previous) return false
          previous = {}
          return true
        },
        record(observation: WorkerPlacementObservation) {
          previous = observation
          return true
        },
      },
    }
    if ((await prepare(input)) === "pending") {
      await Effect.runPromise(sdk.experimental.session.wait({ sessionID: binding.sessionID }))
      assert.equal(await prepare(input), undefined, "native settlement makes placement ready")
    }
  }
}

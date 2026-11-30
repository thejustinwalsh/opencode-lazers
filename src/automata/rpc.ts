import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { timedRpc } from "../diagnostics/stall-probe.ts"
import { authorize } from "../observability/rpc.ts"
import { AutomataRpc } from "./contract.ts"
import type { AutomataOperations } from "./operations.ts"

/** Each command needs an unarchived session of this project whose agent may read it, as the streams do. */
export function registerAutomataRpc(
  ctx: Pick<Plugin.Context, "rpc" | "session" | "permission">,
  operations: AutomataOperations,
  project: { id: string; directory: string },
) {
  const as = <T>(sessionID: string, run: () => T | Promise<T>) =>
    Effect.promise(async () => {
      await authorize(ctx as never, { sessionID }, project.id, project.directory, "read")
      return run()
    })
  return timedRpc(ctx.rpc).register(AutomataRpc, {
    materialize: ({ sessionID, ...input }) => as(sessionID, () => operations.materialize(input)),
    save: ({ sessionID, ...input }) => as(sessionID, () => operations.save(input)),
    setState: ({ sessionID, ...input }) => as(sessionID, () => operations.setState(input)),
    run: ({ sessionID, ...input }) =>
      as(sessionID, () =>
        operations.run({
          id: input.id,
          requestID: input.requestID,
          ...(input.input !== undefined ? { input: input.input } : {}),
          ...(input.retryOf !== undefined ? { retryOf: input.retryOf } : {}),
        }),
      ),
    stop: ({ sessionID, runID }) => as(sessionID, () => operations.stop(runID)),
    discardLocation: ({ sessionID, runID }) =>
      as(sessionID, () => operations.discardLocation(runID)),
  })
}

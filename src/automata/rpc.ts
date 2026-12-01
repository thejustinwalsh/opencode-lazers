import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { timedRpc } from "../diagnostics/stall-probe.ts"
import { authorize } from "../observability/rpc.ts"
import { AutomataRpc, type AutomataCaller } from "./contract.ts"
import type { AutomataOperations } from "./operations.ts"

function caller(input: AutomataCaller): AutomataCaller {
  return "operator" in input ? { operator: input.operator } : { sessionID: input.sessionID }
}

/** Preserve native session authorization; operator commands target one registered live owner. */
export function registerAutomataRpc(
  ctx: Pick<Plugin.Context, "rpc" | "session" | "permission" | "location">,
  operations: AutomataOperations,
  project: { id: string; directory: string },
) {
  const as = <T>(input: AutomataCaller, run: () => T | Promise<T>) =>
    Effect.promise(async (signal) => {
      if ("operator" in input) operations.authorizeOperator(input.operator, ctx.location.directory)
      else
        await authorize(
          ctx as never,
          { sessionID: input.sessionID },
          project.id,
          project.directory,
          "read",
        )
      signal.throwIfAborted()
      return run()
    })
  return timedRpc(ctx.rpc).register(AutomataRpc, {
    materialize: (input) =>
      as(caller(input), () =>
        operations.materialize({
          artifactID: input.artifactID,
          revision: input.revision,
        }),
      ),
    save: (input) =>
      as(caller(input), () =>
        operations.save({
          id: input.id,
          expectedRevision: input.expectedRevision,
          config: input.config,
        }),
      ),
    setState: (input) =>
      as(caller(input), () => operations.setState({ id: input.id, state: input.state })),
    run: (input) =>
      as(caller(input), () =>
        operations.run({
          id: input.id,
          requestID: input.requestID,
          ...(input.input !== undefined ? { input: input.input } : {}),
          ...(input.retryOf !== undefined ? { retryOf: input.retryOf } : {}),
        }),
      ),
    stop: (input) => as(caller(input), () => operations.stop(input.runID)),
    discardLocation: (input) => as(caller(input), () => operations.discardLocation(input.runID)),
  })
}

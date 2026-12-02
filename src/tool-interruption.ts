import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"

/** Abort and wait for the operation's process and workspace cleanup on tool interruption. */
export function settledOnToolInterrupt<A>(work: (signal: AbortSignal) => Promise<A>) {
  return Effect.callback<A, Tool.Error>((resume) => {
    const controller = new AbortController()
    const running = Promise.resolve().then(() => work(controller.signal))
    running.then(
      (value) => resume(Effect.succeed(value)),
      (error: unknown) => resume(Effect.fail(new Tool.Error({ message: String(error) }))),
    )
    return Effect.promise(async () => {
      controller.abort(new Error("tool call interrupted"))
      await running.catch(() => undefined)
    })
  })
}

import { createKeyed } from "@opencode/plugin/gui"
import { createEffect, createSignal, onCleanup, untrack } from "solid-js"
import type { GuiStream } from "../../../streams/gui.ts"
import type { integrationWindowRef } from "../../../streams/sources/code-review-integrations-ref.ts"
import {
  CodeReviewIntegrationSchema,
  type CodeReviewIntegration,
} from "../../integrations/contract.ts"
import type { ReviewIntegrationsTransport } from "./transport.ts"

type Window = GuiStream<typeof integrationWindowRef.columns>

/**
 * One task's live window of landed work. At most one stream is open; a new task or transport
 * replaces it. `slide` and `locate` always act on the stream that is open now, so a control may
 * keep them for its whole life.
 */
export function createIntegrationCatalog(input: {
  taskID: () => string | null | undefined
  transport: () => ReviewIntegrationsTransport | undefined
}) {
  const [stream, setStream] = createSignal<Window>()
  const [wanted, setWanted] = createSignal<CodeReviewIntegration>()
  let move: (direction: number) => void = () => {}
  createKeyed(
    () => {
      const integrations = input.transport()
      const id = input.taskID()
      return integrations && id ? { integrations, id } : undefined
    },
    ({ integrations, id }) => {
      const current = integrations.stream(id)
      setStream(current)
      let moving = false
      createEffect(() => {
        current.items()
        current.error()
        moving = false
      })
      // A baseline can sit many windows in. Show the window that starts there, once per stream.
      let located: string | undefined
      createEffect(() => {
        const entry = wanted()
        if (!entry || entry.taskID !== id || entry.id === located || !current.loaded()) return
        located = entry.id
        untrack(() => {
          const visible = current.items().some((row) => row.integration_id === entry.id)
          if (!visible || current.after())
            current.seek({ key: [entry.createdAt, entry.id], place: "start" })
        })
      })
      const moveCurrent = (direction: number) => {
        if (moving || !current.loaded()) return
        if (!(direction > 0 ? current.after() : current.before())) return
        moving = true
        current.slide(direction * Math.max(1, current.items().length - 1))
      }
      move = moveCurrent
      onCleanup(() => {
        if (move === moveCurrent) move = () => {}
        setStream((open) => (open === current ? undefined : open))
      })
    },
    { equals: (a, b) => a.integrations === b.integrations && a.id === b.id },
  )
  const entries = (): CodeReviewIntegration[] =>
    (stream()?.items() ?? []).flatMap((row) => {
      const parsed = CodeReviewIntegrationSchema.safeParse(row.integration_json)
      return parsed.success && parsed.data.taskID === input.taskID() ? [parsed.data] : []
    })
  return {
    entries,
    error: () => stream()?.error(),
    slide: (direction: number) => move(direction),
    locate: (entry: CodeReviewIntegration) => void setWanted(entry),
  }
}

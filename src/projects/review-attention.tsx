import { createEffect, onCleanup, untrack } from "solid-js"
import type { Plugin } from "@opencode/plugin/gui"
import { Schema } from "effect"
import { Projects } from "./contract.ts"
import type { ReviewAttentionView } from "./contract.ts"

type Ctx = Parameters<Plugin.Setup>[0]
const POLL_MS = 30_000
const AttentionState = Schema.Struct({
  raised: Schema.Array(Schema.String),
  locations: Schema.Array(
    Schema.Struct({
      server: Schema.String,
      directory: Schema.String,
      sessionID: Schema.String,
    }),
  ),
  completionCursors: Schema.optional(
    Schema.Array(
      Schema.Struct({
        key: Schema.String,
        sequence: Schema.Number,
      }),
    ),
  ),
})
export type ReviewAttentionAction = Extract<ReviewAttentionView, { ok: true }>["actions"][number]

export function reviewAttentionNotice(action: ReviewAttentionAction) {
  return {
    title:
      action.kind === "mergeReady"
        ? `PR #${action.pullRequestNumber} ready to merge`
        : action.kind === "autoMergeCompleted"
          ? `PR #${action.pullRequestNumber} merged automatically`
          : action.kind === "humanReviewReady"
            ? `PR #${action.pullRequestNumber} ready for human review`
            : `PR #${action.pullRequestNumber} needs attention`,
    description:
      action.kind === "autoMergeCompleted"
        ? `${action.brief} Open the task to inspect the completed merge.`
        : `${action.brief} Open the task to inspect the current GitHub state.`,
  }
}

type AttentionSession = { server: string; sessionID: string }

export async function notifyReviewAttention(
  ctx: Pick<Ctx, "toast" | "attention">,
  action: ReviewAttentionAction,
  session: AttentionSession,
): Promise<void> {
  const { title, description } = reviewAttentionNotice(action)
  ctx.toast.show({ title, description, persistent: true })
  await ctx.attention.notify({
    id: `lazers-review-attention:${action.id}`,
    title,
    message: description,
    variant: "default",
    session: { server: session.server, id: session.sessionID },
  })
}

/** Replays durable PR readiness actions through the user's visible attention surfaces. */
export function registerReviewAttention(ctx: Ctx): void {
  const state = ctx.storage.store("review-attention", {
    schema: AttentionState,
    initial: { raised: [], locations: [], completionCursors: [] },
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  let polling = false
  const locations = () => {
    const seen = new Set<string>()
    const result: Array<{ server: string; directory: string; sessionID: string }> = []
    const current = ctx.sessions.current()
    if (current?.location?.directory) {
      const key = `${current.server.id}\n${current.location.directory}`
      seen.add(key)
      result.push({
        server: current.server.id,
        directory: current.location.directory,
        sessionID: current.id,
      })
    }
    for (const session of ctx.sessions.list()) {
      const directory = session.location?.directory
      if (!directory) continue
      const key = `${session.server.id}\n${directory}`
      if (seen.has(key)) continue
      seen.add(key)
      result.push({ server: session.server.id, directory, sessionID: session.id })
    }
    for (const location of state.value?.locations ?? []) {
      const key = `${location.server}\n${location.directory}`
      if (seen.has(key)) continue
      seen.add(key)
      result.push(location)
    }
    return result
  }
  const poll = async () => {
    if (polling || ctx.signal.aborted) return
    clearTimeout(timer)
    polling = true
    try {
      const candidates = locations()
      if (state.value && candidates.length) {
        const raised = new Set(state.value.raised)
        const completionCursors = new Map(
          (state.value.completionCursors ?? []).map(({ key, sequence }) => [key, sequence]),
        )
        const remembered = new Map(
          state.value.locations.map((location) => [
            `${location.server}\n${location.directory}`,
            location,
          ]),
        )
        for (const candidate of candidates) {
          try {
            const server = ctx.servers.get(candidate.server)
            if (!server) continue
            const key = `${candidate.server}\n${candidate.directory}`
            const persist = () =>
              state.update((draft) => {
                draft.raised = [...raised].slice(-2_000)
                draft.locations = [...remembered.values()].slice(-64)
                draft.completionCursors = [...completionCursors].map(([cursorKey, sequence]) => ({
                  key: cursorKey,
                  sequence,
                }))
              })
            const result = await server.client.rpc(Projects).reviewAttention(
              {
                sessionID: candidate.sessionID,
                completionCursor: completionCursors.get(key) ?? 0,
              },
              {
                location: { directory: candidate.directory },
                signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(5_000)]),
              },
            )
            remembered.set(key, candidate)
            if (!result.ok) continue
            for (const action of result.actions) {
              if (raised.has(action.id)) continue
              await notifyReviewAttention(ctx, action, candidate)
              raised.add(action.id)
              persist()
            }
            const page = result.autoMergeCompletions
            for (const item of page.items) {
              if (!raised.has(item.action.id)) {
                await notifyReviewAttention(ctx, item.action, candidate)
                raised.add(item.action.id)
              }
              completionCursors.set(key, item.sequence)
              persist()
            }
            const cursor = completionCursors.get(key) ?? 0
            if (page.nextCursor !== null && page.nextCursor > cursor) {
              completionCursors.set(key, page.nextCursor)
              persist()
            }
          } catch {
            if (ctx.signal.aborted) return
          }
        }
        state.update((draft) => {
          draft.raised = [...raised].slice(-2_000)
          draft.locations = [...remembered.values()].slice(-64)
          draft.completionCursors = [...completionCursors].map(([key, sequence]) => ({
            key,
            sequence,
          }))
        })
      }
    } finally {
      polling = false
      if (!ctx.signal.aborted) timer = setTimeout(() => void poll(), POLL_MS)
    }
  }
  createEffect(() => {
    ctx.sessions.list()
    ctx.sessions.current()
    untrack(() => void poll())
  })
  onCleanup(() => {
    if (timer) clearTimeout(timer)
  })
}

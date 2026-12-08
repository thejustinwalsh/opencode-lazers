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
  type PollState = {
    raised: Set<string>
    remembered: Map<string, { server: string; directory: string; sessionID: string }>
    completionCursors: Map<string, number>
  }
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
  const persist = ({ raised, remembered, completionCursors }: PollState) =>
    state.update((draft) => {
      draft.raised = [...raised].slice(-2_000)
      draft.locations = [...remembered.values()].slice(-64)
      draft.completionCursors = [...completionCursors].map(([key, sequence]) => ({
        key,
        sequence,
      }))
    })
  const notifyActions = async (
    actions: ReviewAttentionAction[],
    candidate: AttentionSession & { directory: string },
    pollState: PollState,
  ) => {
    for (const action of actions) {
      if (pollState.raised.has(action.id)) continue
      await notifyReviewAttention(ctx, action, candidate)
      pollState.raised.add(action.id)
      persist(pollState)
    }
  }
  const notifyCompletions = async (
    page: Extract<ReviewAttentionView, { ok: true }>["autoMergeCompletions"],
    candidate: AttentionSession & { directory: string },
    key: string,
    pollState: PollState,
  ) => {
    for (const item of page.items) {
      if (!pollState.raised.has(item.action.id)) {
        await notifyReviewAttention(ctx, item.action, candidate)
        pollState.raised.add(item.action.id)
      }
      pollState.completionCursors.set(key, item.sequence)
      persist(pollState)
    }
    const cursor = pollState.completionCursors.get(key) ?? 0
    if (page.nextCursor !== null && page.nextCursor > cursor) {
      pollState.completionCursors.set(key, page.nextCursor)
      persist(pollState)
    }
  }
  const pollLocation = async (
    candidate: AttentionSession & { directory: string },
    pollState: PollState,
  ) => {
    try {
      const server = ctx.servers.get(candidate.server)
      if (!server) return
      const key = `${candidate.server}\n${candidate.directory}`
      const result = await server.client.rpc(Projects).reviewAttention(
        {
          sessionID: candidate.sessionID,
          completionCursor: pollState.completionCursors.get(key) ?? 0,
        },
        {
          location: { directory: candidate.directory },
          signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(5_000)]),
        },
      )
      pollState.remembered.set(key, candidate)
      if (!result.ok) return
      await notifyActions(result.actions, candidate, pollState)
      await notifyCompletions(result.autoMergeCompletions, candidate, key, pollState)
    } catch {
      if (ctx.signal.aborted) return
    }
  }
  const pollLocations = async () => {
    const candidates = locations()
    if (!state.value || !candidates.length) return
    const pollState: PollState = {
      raised: new Set(state.value.raised),
      completionCursors: new Map(
        (state.value.completionCursors ?? []).map(({ key, sequence }) => [key, sequence]),
      ),
      remembered: new Map(
        state.value.locations.map((location) => [
          `${location.server}\n${location.directory}`,
          location,
        ]),
      ),
    }
    for (const candidate of candidates) await pollLocation(candidate, pollState)
    persist(pollState)
  }
  const poll = async () => {
    if (polling || ctx.signal.aborted) return
    clearTimeout(timer)
    polling = true
    try {
      await pollLocations()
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

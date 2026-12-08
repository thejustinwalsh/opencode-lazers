import { createEffect, onCleanup, untrack } from "solid-js"
import type { Plugin } from "@opencode/plugin/gui"
import { Schema } from "effect"
import { Projects } from "./contract.ts"
import type { ReviewAttentionView } from "./contract.ts"
import { reviewAttentionCandidates } from "./review-attention/candidates.ts"
import { createReviewAttentionPoller } from "./review-attention/poller.ts"

type Ctx = Parameters<Plugin.Setup>[0]
const AttentionState = Schema.Struct({
  raised: Schema.Array(Schema.String),
  // Kept in the schema to read stores written by earlier releases. Never polled: these are not live tabs.
  locations: Schema.Array(
    Schema.Struct({
      server: Schema.String,
      directory: Schema.String,
      sessionID: Schema.String,
    }),
  ),
})
export type ReviewAttentionAction = Extract<ReviewAttentionView, { ok: true }>["actions"][number]

export function reviewAttentionNotice(action: ReviewAttentionAction) {
  return {
    title:
      action.kind === "mergeReady"
        ? `PR #${action.pullRequestNumber} ready to merge`
        : action.kind === "humanReviewReady"
          ? `PR #${action.pullRequestNumber} ready for human review`
          : `PR #${action.pullRequestNumber} needs attention`,
    description: `${action.brief} Open the task to inspect the current GitHub state.`,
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
    initial: { raised: [], locations: [] },
  })
  const poller = createReviewAttentionPoller({
    signal: ctx.signal,
    readSeen: () => state.value?.raised,
    rememberSeen: (raised) => {
      const current = state.value
      if (
        !current ||
        (current.raised.length === raised.length &&
          current.raised.every((id, index) => id === raised[index]))
      )
        return
      state.update((draft) => {
        if (
          draft.raised.length === raised.length &&
          draft.raised.every((id, index) => id === raised[index])
        )
          return
        draft.raised = [...raised]
      })
    },
    query: async (candidate, signal) => {
      if (!state.value) return []
      const server = ctx.servers.get(candidate.server)
      if (!server) return []
      const result = await server.client.rpc(Projects).reviewAttention(
        { sessionID: candidate.sessionID },
        {
          location: candidate.location,
          signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
        },
      )
      return result.ok ? result.actions : []
    },
    notify: (action, candidate) =>
      notifyReviewAttention(ctx, action, {
        server: candidate.server,
        sessionID: candidate.sessionID,
      }),
  })
  createEffect(() => {
    const candidates = reviewAttentionCandidates(ctx.sessions.list(), ctx.sessions.current())
    untrack(() => poller.observe(candidates))
  })
  onCleanup(() => poller.stop())
}

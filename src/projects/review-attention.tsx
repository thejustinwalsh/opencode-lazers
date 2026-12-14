import { createEffect, onCleanup, untrack } from "solid-js"
import type { Plugin } from "@opencode/plugin/gui"
import { Schema } from "effect"
import { Projects } from "./contract.ts"
import type { CompletionSweep, ReviewAttentionView } from "./contract.ts"
import {
  reviewAttentionCandidates,
  type ReviewAttentionCandidate,
} from "./review-attention/candidates.ts"
import { queryReviewAttention } from "./review-attention/completions.ts"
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
  // Durable auto-merge completion cursors, one per polled project. Optional so stores written by
  // earlier releases still decode.
  completionCursors: Schema.optional(
    Schema.Array(
      Schema.Struct({
        key: Schema.String,
        sequence: Schema.Number,
        sweep: Schema.optional(
          Schema.Struct({ after: Schema.Number, through: Schema.NullOr(Schema.Number) }),
        ),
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
type CompletionDelivery = {
  signal?: AbortSignal
  alreadyNotified?: boolean
  resolveSession(): Promise<string | null>
  acknowledge(): Promise<boolean>
  claimToast(): Promise<boolean>
}

export async function notifyReviewAttention(
  ctx: Pick<Ctx, "toast" | "attention"> & Partial<Pick<Ctx, "signal">>,
  action: ReviewAttentionAction,
  session: AttentionSession,
  completion?: CompletionDelivery,
): Promise<void> {
  const { title, description } = reviewAttentionNotice(action)
  const id = `lazers-review-attention:${action.id}`
  const completed = action.kind === "autoMergeCompleted"
  const destination = completed ? await completion?.resolveSession() : session.sessionID
  if (!destination) throw new Error("Merge completion has no available task owner")
  const signal = completion?.signal ?? ctx.signal
  if (completed) signal?.throwIfAborted()
  const showToast = () => ctx.toast.show({ title, description, persistent: true })
  if (!completed) showToast()
  if (!completed || !completion?.alreadyNotified)
    await ctx.attention.notify({
      id,
      title,
      message: description,
      variant: "default",
      session: { server: session.server, id: destination },
    })
  if (!completed || !completion) return
  signal?.throwIfAborted()
  if (!(await completion.acknowledge()) || completion.alreadyNotified) return
  // Attention is independent of the optional toast. A lost claim reply, window close or
  // failure to show may omit the toast; none should make the poller replay attention.
  try {
    if (!signal?.aborted && (await completion.claimToast()) && !signal?.aborted) showToast()
  } catch {
    // Fail closed: the ledger may already have committed the claim.
  }
}

function completionDelivery(
  ctx: Ctx,
  action: ReviewAttentionAction,
  candidate: ReviewAttentionCandidate,
  signal: AbortSignal,
  alreadyNotified: boolean,
): CompletionDelivery {
  const input = {
    sessionID: candidate.sessionID,
    id: action.id,
    projectDirectory: action.projectDirectory,
    taskID: action.taskID,
    targetID: action.targetID,
  }
  const server = () => ctx.servers.get(candidate.server)
  const options = () => ({
    location: candidate.location,
    signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
  })
  return {
    signal,
    alreadyNotified,
    resolveSession: async () =>
      (await server()?.client.rpc(Projects).completionAttentionSession(input, options())) ?? null,
    acknowledge: async () =>
      (await server()?.client.rpc(Projects).acknowledgeCompletionAttention(input, options())) ??
      false,
    claimToast: async () =>
      ctx.app.platform !== "desktop" ||
      ((await server()?.client.rpc(Projects).claimCompletionToast(input, options())) ?? false),
  }
}

/** Replays durable PR readiness actions through the user's visible attention surfaces. */
export function registerReviewAttention(ctx: Ctx): void {
  const state = ctx.storage.store("review-attention", {
    schema: AttentionState,
    initial: { raised: [], locations: [], completionCursors: [] },
  })
  const readCursor = (key: string) => state.value?.completionCursors?.find((row) => row.key === key)
  const writeSweep = (key: string, previous: CompletionSweep, next: CompletionSweep) => {
    state.update((draft) => {
      const rows = draft.completionCursors ?? []
      const current = rows.find((row) => row.key === key)
      const sequence = current?.sequence ?? 0
      const sweep = current?.sweep ?? { after: sequence, through: null }
      if (sweep.after !== previous.after || sweep.through !== previous.through) return
      draft.completionCursors = [
        ...rows.filter((row) => row.key !== key),
        { key, sequence, sweep: next },
      ]
    })
  }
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
      return queryReviewAttention({
        candidate,
        fetchReviewAttention: (input) =>
          server.client.rpc(Projects).reviewAttention(input, {
            location: candidate.location,
            signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
          }),
        readCursor,
        writeSweep,
        signal,
      })
    },
    usesSeen: (action) => action.kind !== "autoMergeCompleted",
    notify: (action, candidate, signal) =>
      notifyReviewAttention(
        ctx,
        action,
        { server: candidate.server, sessionID: candidate.sessionID },
        action.kind === "autoMergeCompleted"
          ? completionDelivery(
              ctx,
              action,
              candidate,
              signal,
              (state.value?.raised ?? []).includes(action.id),
            )
          : undefined,
      ),
  })
  createEffect(() => {
    const candidates = reviewAttentionCandidates(ctx.sessions.list(), ctx.sessions.current())
    untrack(() => poller.observe(candidates))
  })
  onCleanup(() => poller.stop())
}

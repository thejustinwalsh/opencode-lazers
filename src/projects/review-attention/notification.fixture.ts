import type { ReviewAttentionView } from "../contract.ts"
export type ReviewAttentionAction = Extract<ReviewAttentionView, { ok: true }>["actions"][number]

type AttentionSession = { server: string; sessionID: string }
type CompletionDelivery = {
  signal?: AbortSignal
  alreadyNotified?: boolean
  resolveSession(): Promise<string | null>
  acknowledge(): Promise<boolean>
  claimToast(): Promise<boolean>
}

type Notice = { id: string; server: string; sessionId: string; title: string; body: string }
type Services = {
  Toast: { Show(value: unknown): void }
  Notifications: { Notify(value: Notice): void }
}

const native = require("../../../desktop/rune/review-attention.js")
export const reviewAttentionNotice: (action: ReviewAttentionAction) => {
  title: string
  description: string
} = native.noticeFor
export function notifyReviewAttention(
  services: Services,
  action: ReviewAttentionAction,
  session: AttentionSession,
  completion?: CompletionDelivery,
): Promise<void> {
  return native.deliverNotice(
    services,
    action,
    session,
    completion?.signal ?? new AbortController().signal,
    action.kind === "autoMergeCompleted" ? completion : null,
    !!completion?.alreadyNotified,
  )
}

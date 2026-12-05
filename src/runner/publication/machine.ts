import { createMachine, transition } from "xstate"

export type PublicationState = "queued" | "publishing" | "published"
export type PublicationEvent =
  | { type: "CLAIM" }
  | { type: "PUBLISHED" }
  | { type: "RETRY" }
  | { type: "LEASE_EXPIRED" }
  | { type: "REVIEW_ACCEPTED" }

export const publicationMachine = createMachine({
  id: "runner-publication",
  initial: "queued",
  states: {
    queued: { on: { CLAIM: "publishing", REVIEW_ACCEPTED: "queued" } },
    publishing: {
      on: {
        PUBLISHED: "published",
        RETRY: "queued",
        LEASE_EXPIRED: "queued",
        REVIEW_ACCEPTED: "queued",
      },
    },
    published: { on: { REVIEW_ACCEPTED: "queued" } },
  },
})

export function publicationTransition(state: PublicationState, event: PublicationEvent) {
  const current = publicationMachine.resolveState({ value: state, context: {} })
  if (!current.can(event))
    throw new Error(`Invalid publication transition ${state} → ${event.type}`)
  return transition(publicationMachine, current, event)[0].value as PublicationState
}

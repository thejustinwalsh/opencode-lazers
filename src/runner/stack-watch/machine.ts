import { createMachine, transition } from "xstate"

export type StackWatchState = "queued" | "polling" | "ready" | "retrying" | "terminal"
export type StackWatchEvent =
  | { type: "CLAIM" }
  | { type: "OBSERVED" }
  | { type: "TERMINAL" }
  | { type: "RETRY" }
  | { type: "LEASE_EXPIRED" }
  | { type: "WAKE" }

export const stackWatchMachine = createMachine({
  id: "runner-stack-watch",
  initial: "queued",
  states: {
    queued: { on: { CLAIM: "polling" } },
    polling: {
      on: {
        OBSERVED: "ready",
        TERMINAL: "terminal",
        RETRY: "retrying",
        LEASE_EXPIRED: "retrying",
      },
    },
    ready: { on: { CLAIM: "polling" } },
    retrying: { on: { CLAIM: "polling" } },
    terminal: { on: { CLAIM: "polling", WAKE: "queued" } },
  },
})

export function stackWatchTransition(state: StackWatchState, event: StackWatchEvent) {
  const current = stackWatchMachine.resolveState({ value: state, context: {} })
  if (!current.can(event))
    throw new Error(`Invalid stack watch transition ${state} → ${event.type}`)
  return transition(stackWatchMachine, current, event)[0].value as StackWatchState
}

export const stackMergeMachine = createMachine({
  id: "runner-stack-merge",
  initial: "idle",
  states: {
    idle: { on: { SEND: "claimed" } },
    claimed: { on: { ACK: "submitted", UNKNOWN: "pending", LANDED: "idle", DISPOSED: "idle" } },
    submitted: { on: { LANDED: "idle", DISPOSED: "idle" } },
    pending: { on: { ACK: "submitted", LANDED: "idle", DISPOSED: "idle" } },
  },
})

export function mergeIntentTransition(
  state: string,
  type: "SEND" | "ACK" | "UNKNOWN" | "LANDED" | "DISPOSED",
) {
  const current = stackMergeMachine.resolveState({ value: state, context: {} })
  if (!current.can({ type })) throw new Error(`Cannot ${type} a ${state} stack merge`)
  return transition(stackMergeMachine, current, { type })[0].value as string
}

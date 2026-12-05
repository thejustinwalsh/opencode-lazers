import { createMachine, transition } from "xstate"

export type PrDeliveryState = "bound" | "standalone" | "stacked" | "merged" | "closed" | "reconcile"
export type PrDeliveryEvent =
  | { type: "OBSERVED_STANDALONE" }
  | { type: "OBSERVED_STACKED" }
  | { type: "OBSERVED_MERGED" }
  | { type: "OBSERVED_CLOSED" }
  | { type: "RECONCILE" }
  | { type: "REBIND" }

export const prDeliveryMachine = createMachine({
  id: "runner-pr-delivery",
  initial: "bound",
  on: {
    OBSERVED_STANDALONE: ".standalone",
    OBSERVED_STACKED: ".stacked",
    OBSERVED_MERGED: ".merged",
    OBSERVED_CLOSED: ".closed",
    RECONCILE: ".reconcile",
    REBIND: ".bound",
  },
  states: { bound: {}, standalone: {}, stacked: {}, merged: {}, closed: {}, reconcile: {} },
})

export function prDeliveryTransition(state: PrDeliveryState, event: PrDeliveryEvent) {
  const current = prDeliveryMachine.resolveState({ value: state, context: {} })
  if (!current.can(event))
    throw new Error(`Invalid PR delivery transition ${state} → ${event.type}`)
  return transition(prDeliveryMachine, current, event)[0].value as PrDeliveryState
}

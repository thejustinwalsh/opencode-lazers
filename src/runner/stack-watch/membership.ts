import type { PrDeliveryRow } from "../pr-delivery/store.ts"

export type StackWatchMembershipChange =
  | { kind: "unchanged" }
  | { kind: "attach"; nextStackNumber: number }
  | { kind: "detach"; previousStackNumber: number }
  | { kind: "rebind"; previousStackNumber: number; nextStackNumber: number }

export function stackWatchMembershipChange(
  currentStackNumber: number | null,
  after: PrDeliveryRow,
): StackWatchMembershipChange {
  if (after.stackStatus === "gone") return { kind: "unchanged" }
  const next = after.currentStackNumber
  if (currentStackNumber === next) return { kind: "unchanged" }
  if (currentStackNumber === null && next === null) return { kind: "unchanged" }
  if (currentStackNumber === null && next !== null) return { kind: "attach", nextStackNumber: next }
  if (currentStackNumber !== null && next === null)
    return { kind: "detach", previousStackNumber: currentStackNumber }
  return { kind: "rebind", previousStackNumber: currentStackNumber!, nextStackNumber: next! }
}

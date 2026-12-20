import { expect, test } from "bun:test"
import {
  schedulingConflict,
  selectSchedulingCandidates,
  type SchedulingReservation,
} from "./scheduling-selection.ts"

// Finite path universe distinguishes every scope in the generated domain. The independent
// oracle treats enrolled PRs as delivery resources and shared/legacy work as checkout resources.
const scopes = [
  [],
  ["src/a.ts"],
  ["src/b.ts"],
  ["docs/readme.md"],
  ["src/**"],
  ["**"],
  ["./src/a.ts", "docs/readme.md"],
]
const covers = [[], [0], [1], [2], [0, 1], [0, 1, 2], [0, 2]]
const homes = [undefined, "/home/a", "/home/b"]
const targets = [undefined, "pr-a", "pr-b"]
const domain = [false, true].flatMap((shared) =>
  homes.flatMap((workspaceKey) =>
    targets.flatMap((prTargetID) =>
      scopes.map((scope, index) => ({
        shared,
        workspaceKey,
        prTargetID,
        scopes: scope,
        paths: covers[index]!,
      })),
    ),
  ),
)
type Resource = (typeof domain)[number]
function conflicts(a: Resource, b: Resource) {
  // A checkout with two participants that share it is always exclusive. Each enrolled PR
  // is exclusive across homes, and different isolated PRs can legitimately overlap in files.
  if (a.workspaceKey === b.workspaceKey && a.shared && b.shared) return true
  if (a.prTargetID !== undefined && b.prTargetID !== undefined) return a.prTargetID === b.prTargetID
  if (a.workspaceKey !== b.workspaceKey) return false
  if (a.shared || b.shared) return (a.shared ? b : a).prTargetID === undefined
  return a.paths.some((path) => b.paths.includes(path))
}

test("every combination of shared, isolated, workspace, scope and PR reservations follows delivery semantics", () => {
  for (const a of domain)
    for (const b of domain) {
      const expected = conflicts(a, b)
      const witness = JSON.stringify([a, b])
      expect(schedulingConflict(a, b), witness).toBe(expected)
      expect(schedulingConflict(b, a), witness).toBe(expected)
    }
})

test("generated admission orders partition candidates, select every eligible task and identify real blockers", () => {
  // Reproducible seed printed in every failing witness. Vary list length, order and previously
  // admitted reservations; every selected task must be independent of all earlier admissions.
  let seed = 0x6c617a65
  const choose = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return domain[seed % domain.length]!
  }
  for (let trial = 0; trial < 1500; trial++) {
    for (const shared of [false, true]) {
      const initial = Array.from({ length: trial % 4 }, (_, n) => ({
        ...choose(),
        taskID: `active-${n}`,
      }))
      const candidates = Array.from({ length: 1 + (trial % 8) }, (_, n) => ({
        ...choose(),
        shared,
        taskID: `candidate-${n}`,
      }))
      const result = selectSchedulingCandidates(
        shared ? "shared" : "isolated",
        candidates,
        initial satisfies SchedulingReservation[],
      )
      const admitted = [...initial]
      const witness = `trial=${trial} shared=${shared} seed=${seed}`
      for (const candidate of candidates) {
        const blockers = admitted.filter((other) => conflicts(candidate, other))
        const selected = result.selectedTaskIDs.includes(candidate.taskID)
        expect(selected, witness).toBe(blockers.length === 0)
        if (selected) {
          expect(result.holds.has(candidate.taskID), witness).toBe(false)
          admitted.push(candidate)
        } else {
          expect(result.holds.get(candidate.taskID)?.reservationTaskIDs, witness).toEqual(
            blockers.map((other) => other.taskID),
          )
        }
      }
      expect(result.selectedTaskIDs.length + result.holds.size, witness).toBe(candidates.length)
      expect(new Set(result.selectedTaskIDs).size, witness).toBe(result.selectedTaskIDs.length)
    }
  }
})

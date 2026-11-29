import { expect, test } from "bun:test"
import { amendedEditScope, heldReservation, narrowingProblem } from "./model.ts"

test("a replacement narrows only by exact files or literal subtrees the edit scope covers", () => {
  expect(narrowingProblem(["src/a/**", "src/b/x.ts"], ["src/**"])).toBeUndefined()
  expect(narrowingProblem(["src/a/b/**"], ["src/a/**"])).toBeUndefined()
  expect(narrowingProblem(["anything/**"], ["**"])).toBeUndefined()
  expect(narrowingProblem(["src/x.ts"], ["src/*.ts"])).toBeUndefined()
  expect(narrowingProblem(["src/a/**"], ["src/a/**"])).toBeUndefined()
  expect(narrowingProblem(["src/ab/**"], ["src/a/**"])).toContain("not covered")
  expect(narrowingProblem(["src/a/**"], ["src/*.ts"])).toContain("not covered")
  expect(narrowingProblem(["src/*.ts"], ["src/**"])).toContain("ambiguous")
  expect(narrowingProblem(["src/a/"], ["src/**"])).toContain("ambiguous")
  expect(narrowingProblem(["src/**/x.ts"], ["src/**"])).toContain("ambiguous")
})

test("a narrowing replaces the edit scope and holds the old reservation until delivered", () => {
  expect(amendedEditScope(["src/**"], { writeScope: ["x.ts"] })).toEqual(["src/**", "x.ts"])
  const narrowed = {
    writeScope: ["src/a/**"],
    baseline: ["src/a/**"],
    narrowing: { reservation: ["src/**"], effectIDs: ["e"] },
  }
  expect(amendedEditScope(["src/**"], narrowed)).toEqual(["src/a/**"])
  expect(heldReservation(["src/a/**"], narrowed, () => false)).toEqual(["src/a/**", "src/**"])
  expect(heldReservation(["src/a/**"], narrowed, () => true)).toEqual(["src/a/**"])
  expect(heldReservation(["src/**"], { writeScope: ["x.ts"] }, () => false)).toEqual(["src/**"])
})

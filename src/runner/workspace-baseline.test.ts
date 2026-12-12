import { expect, test } from "bun:test"
import { workspaceBaselinePaths, withBaselineAttestation } from "./runtime-helpers.ts"

test("workspaceBaselinePaths reads the recorded baseline and tolerates legacy policies", () => {
  expect(
    workspaceBaselinePaths({
      policy: JSON.stringify({ workspaceBaseline: { paths: ["a.txt", "design/notes.md"] } }),
    }),
  ).toEqual(["a.txt", "design/notes.md"])
  expect(workspaceBaselinePaths({ policy: JSON.stringify({ workspaceMode: "shared" }) })).toEqual(
    [],
  )
  expect(workspaceBaselinePaths({ policy: "{}" })).toEqual([])
  expect(workspaceBaselinePaths({ policy: "not json" })).toEqual([])
  expect(
    workspaceBaselinePaths({
      policy: JSON.stringify({ workspaceBaseline: { paths: ["ok", 42, null] } }),
    }),
  ).toEqual(["ok"])
})

test("baseline paths the worker did not select stay attested; selected paths stay the worker's", () => {
  const baseline = ["design/notes.md", ".opencode/opencode.json", "old.txt"]
  const stillDirty = ["design/notes.md", ".opencode/opencode.json", "old.txt", "src/new.ts"]
  // The worker selected its own file and attested one baseline file itself.
  expect(withBaselineAttestation(["src/new.ts"], ["old.txt"], baseline, stillDirty)).toEqual([
    "old.txt",
    "design/notes.md",
    ".opencode/opencode.json",
  ])
  // A baseline path the worker committed stays committed; the others are still attested.
  expect(withBaselineAttestation(["old.txt"], undefined, baseline, stillDirty)).toEqual([
    "design/notes.md",
    ".opencode/opencode.json",
  ])
  // No baseline: the authored value passes through untouched.
  expect(withBaselineAttestation(undefined, undefined, [], stillDirty)).toBe(undefined)
  // Stale baseline paths (committed away since dispatch) are not attested.
  expect(withBaselineAttestation(undefined, undefined, ["gone.txt"], ["src/new.ts"])).toBe(
    undefined,
  )
})

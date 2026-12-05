import { expect, test } from "bun:test"
import { StackControlInput, selectedStackMembers } from "./stack-tool.ts"
import type { StackSnapshot } from "../runner/stack-watch/host.ts"

const snapshot: StackSnapshot = {
  repository: "github.com/example/project",
  stackNumber: 4,
  trunk: "main",
  members: [
    {
      number: 41,
      url: "https://github.com/example/project/pull/41",
      state: "OPEN",
      draft: false,
      base: "main",
      branch: "feat/base",
      head: "1".repeat(40),
      mergedAt: null,
    },
    {
      number: 42,
      url: "https://github.com/example/project/pull/42",
      state: "OPEN",
      draft: false,
      base: "feat/base",
      branch: "feat/consumer",
      head: "2".repeat(40),
      mergedAt: null,
    },
    {
      number: 43,
      url: "https://github.com/example/project/pull/43",
      state: "OPEN",
      draft: false,
      base: "feat/consumer",
      branch: "feat/ui",
      head: "3".repeat(40),
      mergedAt: null,
    },
  ],
}

test("stack controls accept inspection, prefix and explicitly authorized merge inputs", () => {
  expect(StackControlInput.parse({ action: "inspect", taskID: crypto.randomUUID() })).toMatchObject(
    {
      action: "inspect",
    },
  )
  expect(
    StackControlInput.parse({
      action: "merge",
      taskID: crypto.randomUUID(),
      mergeMethod: "squash",
      authorized: true,
    }),
  ).toMatchObject({ action: "merge", authorized: true })
  expect(() =>
    StackControlInput.parse({
      action: "merge",
      taskID: crypto.randomUUID(),
      mergeMethod: "merge",
      authorized: false,
    }),
  ).toThrow()
  expect(
    StackControlInput.parse({
      action: "hold",
      taskID: crypto.randomUUID(),
      reason: "Wait for review",
    }),
  ).toMatchObject({ action: "hold", reason: "Wait for review" })
  expect(
    StackControlInput.parse({ action: "heal", taskID: crypto.randomUUID(), authorized: true }),
  ).toMatchObject({ action: "heal", authorized: true })
})

test("a prefix selects every lower layer through the requested PR", () => {
  expect(selectedStackMembers(snapshot, { kind: "prefix", through: 42 })).toEqual([41, 42])
  expect(selectedStackMembers(snapshot, { kind: "whole" })).toEqual([41, 42, 43])
  expect(() => selectedStackMembers(snapshot, { kind: "prefix", through: 99 })).toThrow(
    "not in the observed stack",
  )
})

test("a prefix cannot include an already merged or closed layer", () => {
  const merged = { ...snapshot, members: snapshot.members.map((member) => ({ ...member })) }
  merged.members[0]!.state = "MERGED"
  expect(() => selectedStackMembers(merged, { kind: "prefix", through: 42 })).toThrow("non-open")
})

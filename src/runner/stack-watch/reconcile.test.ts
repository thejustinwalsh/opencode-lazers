import { expect, test } from "bun:test"
import {
  reconcileObservedStack,
  type EnrolledStackMember,
  type ObservedStack,
} from "./reconcile.ts"

const head = (digit: string) => digit.repeat(40)
const enrolled: EnrolledStackMember[] = [
  {
    targetID: "target-bottom",
    repository: "github.com/acme/project",
    pullRequestNumber: 10,
    branch: "feat/base",
    baseBranch: "main",
    observedHead: head("a"),
    ordinal: 0,
  },
  {
    targetID: "target-middle",
    repository: "github.com/acme/project",
    pullRequestNumber: 11,
    branch: "feat/middle",
    baseBranch: "feat/base",
    observedHead: head("b"),
    ordinal: 1,
  },
  {
    targetID: "target-top",
    repository: "github.com/acme/project",
    pullRequestNumber: 12,
    branch: "feat/top",
    baseBranch: "feat/middle",
    observedHead: head("c"),
    ordinal: 2,
  },
]

function stack(overrides: Partial<ObservedStack["members"][number]>[] = []): ObservedStack {
  const values = [
    {
      pullRequestNumber: 10,
      repository: "github.com/acme/project",
      base: { ref: "main", sha: head("0") },
      head: { ref: "feat/base", sha: head("a") },
      state: "OPEN" as const,
      mergedAt: null,
    },
    {
      pullRequestNumber: 11,
      repository: "github.com/acme/project",
      base: { ref: "feat/base", sha: head("a") },
      head: { ref: "feat/middle", sha: head("b") },
      state: "OPEN" as const,
      mergedAt: null,
    },
    {
      pullRequestNumber: 12,
      repository: "github.com/acme/project",
      base: { ref: "feat/middle", sha: head("b") },
      head: { ref: "feat/top", sha: head("c") },
      state: "OPEN" as const,
      mergedAt: null,
    },
  ]
  for (const [index, override] of overrides.entries()) Object.assign(values[index]!, override)
  return {
    stackID: 4,
    repository: "github.com/acme/project",
    trunk: "main",
    trunkHead: head("d"),
    members: values,
  }
}

test("a confirmed prefix produces merge records and retargets the surviving bottom", () => {
  const observed = stack([
    { state: "MERGED", mergedAt: "2026-12-05T12:00:00Z" },
    { base: { ref: "main", sha: head("d") } },
  ])
  expect(reconcileObservedStack(enrolled, observed)).toEqual({
    status: "advanced",
    stackID: 4,
    mergedPrefix: 1,
    topPullRequestNumber: 12,
    actions: [
      {
        kind: "merged",
        targetID: "target-bottom",
        pullRequestNumber: 10,
        mergedAt: "2026-12-05T12:00:00Z",
      },
      {
        kind: "retarget",
        targetID: "target-middle",
        pullRequestNumber: 11,
        fromBase: "feat/base",
        toBase: "main",
        toBaseHead: head("d"),
      },
    ],
  })
})

test("a partial merge keeps the upper PR identities and does not invent a new head", () => {
  const observed = stack([
    { state: "MERGED", mergedAt: "2026-12-05T12:00:00Z" },
    { state: "MERGED", mergedAt: "2026-12-05T12:01:00Z", base: { ref: "main", sha: head("d") } },
    { base: { ref: "main", sha: head("d") } },
  ])
  const result = reconcileObservedStack(enrolled, observed)
  expect(result.mergedPrefix).toBe(2)
  expect(result.actions.at(-1)).toEqual({
    kind: "retarget",
    targetID: "target-top",
    pullRequestNumber: 12,
    fromBase: "feat/middle",
    toBase: "main",
    toBaseHead: head("d"),
  })
})

test("a changed open head is held for an architect decision", () => {
  const observed = stack([{ head: { ref: "feat/base", sha: head("e") } }])
  expect(reconcileObservedStack(enrolled, observed)).toMatchObject({
    status: "hold",
    reason: "Pull request #10 head changed outside the recorded target",
  })
})

test("a closed unmerged member and an incomplete observation are held", () => {
  expect(reconcileObservedStack(enrolled, stack([{ state: "CLOSED" }]))).toMatchObject({
    status: "hold",
    reason: "Pull request #10 is closed without a merge",
  })
  expect(
    reconcileObservedStack(enrolled, { ...stack(), members: stack().members.slice(0, 2) }),
  ).toMatchObject({
    status: "hold",
    reason: "The remote stack observation does not include every enrolled member",
  })
})

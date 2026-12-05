import { z } from "zod"

const ObjectID = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/)

/** The durable identity of one PR enrolled in a task's delivery target. */
export const EnrolledStackMember = z.strictObject({
  targetID: z.string().min(1),
  repository: z.string().min(1),
  pullRequestNumber: z.number().int().positive(),
  branch: z.string().min(1),
  baseBranch: z.string().min(1),
  observedHead: ObjectID,
  ordinal: z.number().int().nonnegative(),
})
export type EnrolledStackMember = z.infer<typeof EnrolledStackMember>

/** Facts returned by the GitHub Stacks API and the PR reads for one observation. */
const StackRef = z.strictObject({
  ref: z.string().min(1),
  sha: ObjectID.optional(),
})

export const ObservedStackMember = z.strictObject({
  pullRequestNumber: z.number().int().positive(),
  repository: z.string().min(1),
  base: StackRef,
  head: StackRef.extend({ sha: ObjectID }),
  state: z.enum(["OPEN", "MERGED", "CLOSED"]),
  mergedAt: z.string().datetime({ offset: true }).nullable(),
})
export type ObservedStackMember = z.infer<typeof ObservedStackMember>

export const ObservedStack = z.strictObject({
  stackID: z.union([z.string().min(1), z.number().int().positive()]),
  repository: z.string().min(1),
  trunk: z.string().min(1),
  trunkHead: ObjectID.optional(),
  members: z.array(ObservedStackMember).min(1),
})
export type ObservedStack = z.infer<typeof ObservedStack>

export type StackReconciliationAction =
  | {
      kind: "merged"
      targetID: string
      pullRequestNumber: number
      mergedAt: string
    }
  | {
      kind: "retarget"
      targetID: string
      pullRequestNumber: number
      fromBase: string
      toBase: string
      toBaseHead?: string
    }

export type StackReconciliation = {
  status: "unchanged" | "advanced" | "hold"
  stackID: string | number
  mergedPrefix: number
  topPullRequestNumber: number | undefined
  actions: readonly StackReconciliationAction[]
  reason?: string
}

function normalized(value: string): string {
  return value.toLowerCase()
}

function hold(observed: ObservedStack, reason: string, mergedPrefix = 0): StackReconciliation {
  return {
    status: "hold",
    stackID: observed.stackID,
    mergedPrefix,
    topPullRequestNumber: observed.members.at(-1)?.pullRequestNumber,
    actions: [],
    reason,
  }
}

/**
 * Reconcile an observed remote stack without performing a Git or GitHub mutation.
 *
 * Only a contiguous merged prefix is actionable. The caller applies the returned actions in one
 * durable transaction, then reads the stack again. A changed open head, a closed unmerged PR, a
 * missing member, or a changed branch identity is a hold because the observation does not prove
 * what happened to the reviewed work. A merged PR is retained in the observed stack identity so
 * the suffix can be healed after GitHub retargets its first surviving base to the trunk.
 */
export function reconcileObservedStack(
  enrolledInput: readonly EnrolledStackMember[],
  observedInput: ObservedStack,
): StackReconciliation {
  const observed = ObservedStack.parse(observedInput)
  const enrolled = [...enrolledInput].sort((a, b) => a.ordinal - b.ordinal)
  if (enrolled.length === 0) return hold(observed, "The enrolled stack has no members")
  if (normalized(enrolled[0]!.repository) !== normalized(observed.repository))
    return hold(observed, "The observed stack repository differs from the enrolled targets")
  if (new Set(enrolled.map((member) => member.pullRequestNumber)).size !== enrolled.length)
    return hold(observed, "The enrolled stack has duplicate pull request identities")
  if (
    new Set(observed.members.map((member) => member.pullRequestNumber)).size !==
    observed.members.length
  )
    return hold(observed, "The observed stack has duplicate pull request identities")
  if (observed.members.length !== enrolled.length)
    return hold(observed, "The remote stack observation does not include every enrolled member")

  const byNumber = new Map(observed.members.map((member) => [member.pullRequestNumber, member]))
  const ordered = enrolled.map((member) => byNumber.get(member.pullRequestNumber))
  if (ordered.some((member) => !member))
    return hold(observed, "The remote stack is missing an enrolled pull request")

  for (let index = 0; index < enrolled.length; index += 1) {
    const expected = enrolled[index]!
    const actual = ordered[index]!
    if (
      normalized(actual!.repository) !== normalized(expected.repository) ||
      actual!.head.ref !== expected.branch
    )
      return hold(
        observed,
        `Pull request #${expected.pullRequestNumber} changed repository or head branch`,
      )
  }

  let mergedPrefix = 0
  while (mergedPrefix < ordered.length && ordered[mergedPrefix]!.state === "MERGED") {
    const member = ordered[mergedPrefix]!
    if (!member.mergedAt)
      return hold(
        observed,
        `Merged pull request #${member.pullRequestNumber} has no merge time`,
        mergedPrefix,
      )
    mergedPrefix += 1
  }
  const firstUnmerged = ordered[mergedPrefix]
  if (firstUnmerged?.state === "CLOSED")
    return hold(
      observed,
      `Pull request #${firstUnmerged.pullRequestNumber} is closed without a merge`,
      mergedPrefix,
    )

  for (let index = mergedPrefix; index < enrolled.length; index += 1) {
    const expected = enrolled[index]!
    const actual = ordered[index]!
    if (actual!.state !== "OPEN")
      return hold(observed, `Pull request #${actual!.pullRequestNumber} is not open`, mergedPrefix)
    if (actual!.head.sha !== expected.observedHead)
      return hold(
        observed,
        `Pull request #${actual!.pullRequestNumber} head changed outside the recorded target`,
        mergedPrefix,
      )
    const expectedBase =
      index === mergedPrefix && mergedPrefix > 0 ? observed.trunk : enrolled[index - 1]?.branch
    if (expectedBase && actual!.base.ref !== expectedBase)
      return hold(
        observed,
        `Pull request #${actual!.pullRequestNumber} still targets ${actual!.base.ref}; expected ${expectedBase}`,
        mergedPrefix,
      )
  }

  const actions: StackReconciliationAction[] = []
  for (let index = 0; index < mergedPrefix; index += 1) {
    const member = ordered[index]!
    actions.push({
      kind: "merged",
      targetID: enrolled[index]!.targetID,
      pullRequestNumber: member.pullRequestNumber,
      mergedAt: member.mergedAt!,
    })
  }
  if (mergedPrefix > 0 && firstUnmerged) {
    const target = enrolled[mergedPrefix]!
    actions.push({
      kind: "retarget",
      targetID: target.targetID,
      pullRequestNumber: firstUnmerged.pullRequestNumber,
      fromBase: target.baseBranch,
      toBase: observed.trunk,
      ...(observed.trunkHead ? { toBaseHead: observed.trunkHead } : {}),
    })
  }
  return {
    status: mergedPrefix > 0 ? "advanced" : "unchanged",
    stackID: observed.stackID,
    mergedPrefix,
    topPullRequestNumber: observed.members.at(-1)?.pullRequestNumber,
    actions,
  }
}

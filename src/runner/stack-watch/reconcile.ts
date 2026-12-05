import { z } from "zod"
import type { Database } from "bun:sqlite"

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

export type StackWatchDatabaseMember = {
  number: number
  state: "OPEN" | "MERGED" | "CLOSED"
  mergedAt: string | null
  headRefName: string
  headRefOid: string
  baseRefName: string
}

export type StackWatchDatabaseReconciliation = StackReconciliation & {
  updatedTargetIDs: readonly string[]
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

type TargetRow = {
  target_id: string
  branch: string
  base_branch: string
  base_revision: string
  observed_head: string
  pull_request_json: string | null
}

function pullRequestNumber(value: string | null): number | undefined {
  if (!value) return undefined
  try {
    const parsed = JSON.parse(value) as { number?: unknown; url?: unknown }
    if (typeof parsed.number === "number" && Number.isSafeInteger(parsed.number))
      return parsed.number
    if (typeof parsed.url === "string") {
      const match = /\/pull\/(\d+)\/?$/.exec(parsed.url)
      if (match) return Number(match[1])
    }
  } catch {
    return undefined
  }
  return undefined
}

/**
 * Apply a confirmed observation to the durable target rows in the caller's transaction.
 * Members without a LAZERS target are treated as external stack layers and never written. The
 * caller must persist the watch snapshot in the same transaction after this returns.
 */
export function reconcileStackWatchIn(input: {
  db: Database
  projectDirectory: string
  repository: string
  trunk: string
  trunkHead?: string
  expectedTrunk?: string
  members: readonly StackWatchDatabaseMember[]
  now?: number
}): StackWatchDatabaseReconciliation {
  if (input.expectedTrunk && input.expectedTrunk !== input.trunk)
    return {
      status: "hold",
      stackID: "database",
      mergedPrefix: 0,
      topPullRequestNumber: input.members.at(-1)?.number,
      actions: [],
      updatedTargetIDs: [],
      reason: `The observed stack trunk ${input.trunk} differs from the recorded trunk ${input.expectedTrunk}`,
    }
  const targets = input.db
    .query<TargetRow, [string, string]>(
      `SELECT target_id,branch,base_branch,base_revision,observed_head,pull_request_json
       FROM code_review_integration_targets
       WHERE project_directory=? AND lower(repository)=lower(?)`,
    )
    .all(input.projectDirectory, input.repository)
  const byNumber = new Map<number, TargetRow>()
  for (const target of targets) {
    const number = pullRequestNumber(target.pull_request_json)
    if (number !== undefined) byNumber.set(number, target)
  }
  let mergedPrefix = 0
  while (mergedPrefix < input.members.length && input.members[mergedPrefix]!.state === "MERGED") {
    const member = input.members[mergedPrefix]!
    if (!member.mergedAt)
      return {
        status: "hold",
        stackID: "database",
        mergedPrefix,
        topPullRequestNumber: input.members.at(-1)?.number,
        actions: [],
        updatedTargetIDs: [],
        reason: `Merged pull request #${member.number} has no merge time`,
      }
    mergedPrefix += 1
  }
  const firstUnmerged = input.members[mergedPrefix]
  if (firstUnmerged?.state === "CLOSED")
    return {
      status: "hold",
      stackID: "database",
      mergedPrefix,
      topPullRequestNumber: input.members.at(-1)?.number,
      actions: [],
      updatedTargetIDs: [],
      reason: `Pull request #${firstUnmerged.number} is closed without a merge`,
    }
  const actions: StackReconciliationAction[] = []
  const updates: Array<{ target: TargetRow; baseRevision: string }> = []
  for (let index = 0; index < input.members.length; index += 1) {
    const member = input.members[index]!
    const target = byNumber.get(member.number)
    if (!target) continue
    if (target.branch !== member.headRefName)
      return {
        status: "hold",
        stackID: "database",
        mergedPrefix,
        topPullRequestNumber: input.members.at(-1)?.number,
        actions: [],
        updatedTargetIDs: [],
        reason: `Pull request #${member.number} changed its head branch`,
      }
    if (target.observed_head !== member.headRefOid)
      return {
        status: "hold",
        stackID: "database",
        mergedPrefix,
        topPullRequestNumber: input.members.at(-1)?.number,
        actions: [],
        updatedTargetIDs: [],
        reason: `Pull request #${member.number} head changed outside the recorded target`,
      }
    if (member.state === "MERGED") {
      actions.push({
        kind: "merged",
        targetID: target.target_id,
        pullRequestNumber: member.number,
        mergedAt: member.mergedAt!,
      })
      continue
    }
    const retargetedBottom = index === mergedPrefix && mergedPrefix > 0
    const expectedBase = retargetedBottom ? input.trunk : target.base_branch
    if (member.baseRefName !== expectedBase || (retargetedBottom && target.base_branch !== input.trunk)) {
      if (!retargetedBottom)
        return {
          status: "hold",
          stackID: "database",
          mergedPrefix,
          topPullRequestNumber: input.members.at(-1)?.number,
          actions: [],
          updatedTargetIDs: [],
          reason: `Pull request #${member.number} targets ${member.baseRefName}; expected ${expectedBase}`,
        }
      if (!input.trunkHead)
        return {
          status: "hold",
          stackID: "database",
          mergedPrefix,
          topPullRequestNumber: input.members.at(-1)?.number,
          actions: [],
          updatedTargetIDs: [],
          reason: `Pull request #${member.number} was retargeted but the new trunk head is unavailable`,
        }
      updates.push({ target, baseRevision: input.trunkHead })
      actions.push({
        kind: "retarget",
        targetID: target.target_id,
        pullRequestNumber: member.number,
        fromBase: target.base_branch,
        toBase: input.trunk,
        toBaseHead: input.trunkHead,
      })
    }
  }
  const now = input.now ?? Date.now()
  for (const update of updates) {
    const changed = input.db
      .query(
        `UPDATE code_review_integration_targets SET base_branch=?,base_revision=?,updated_at=?
       WHERE project_directory=? AND target_id=? AND base_branch=? AND base_revision=? AND observed_head=?`,
      )
      .run(
        input.trunk,
        update.baseRevision,
        now,
        input.projectDirectory,
        update.target.target_id,
        update.target.base_branch,
        update.target.base_revision,
        update.target.observed_head,
      )
    if (changed.changes !== 1)
      throw new Error("Integration target changed while reconciling the observed stack")
    input.db
      .query(
        `UPDATE runner_publications SET base_branch=?,updated_at=? WHERE project_directory=? AND target_id=?`,
      )
      .run(input.trunk, now, input.projectDirectory, update.target.target_id)
  }
  return {
    status: mergedPrefix > 0 ? "advanced" : "unchanged",
    stackID: "database",
    mergedPrefix,
    topPullRequestNumber: input.members.at(-1)?.number,
    actions,
    updatedTargetIDs: updates.map((update) => update.target.target_id),
  }
}

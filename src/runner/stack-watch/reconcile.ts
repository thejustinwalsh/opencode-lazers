import { z } from "zod"
import type { Database } from "bun:sqlite"

const ObjectID = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/)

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
  baseRefOid?: string | null
}

export type StackWatchDatabaseReconciliation = StackReconciliation & {
  updatedTargetIDs: readonly string[]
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
  const numbers = input.members.map((member) => member.number)
  const targetPlaceholders = numbers.map(() => "?").join(",")
  const targets = numbers.length
    ? input.db
        .query<TargetRow, [string, string, ...number[]]>(
          `SELECT target_id,branch,base_branch,base_revision,observed_head,pull_request_json
           FROM code_review_integration_targets
           WHERE project_directory=? AND lower(repository)=lower(?)
             AND CAST(json_extract(pull_request_json,'$.number') AS INTEGER) IN (${targetPlaceholders})
           LIMIT ?`,
        )
        .all(input.projectDirectory, input.repository, ...numbers, numbers.length + 1)
    : []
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
  const survivingBaseHead = input.trunkHead ?? firstUnmerged?.baseRefOid ?? undefined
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
    if (retargetedBottom) {
      if (member.baseRefName !== input.trunk)
        return {
          status: "hold",
          stackID: "database",
          mergedPrefix,
          topPullRequestNumber: input.members.at(-1)?.number,
          actions: [],
          updatedTargetIDs: [],
          reason: `Pull request #${member.number} still targets ${member.baseRefName}; wait for GitHub to retarget it to ${input.trunk} or use the explicit heal control`,
        }
      if (target.base_branch === input.trunk) continue
      if (!survivingBaseHead)
        return {
          status: "hold",
          stackID: "database",
          mergedPrefix,
          topPullRequestNumber: input.members.at(-1)?.number,
          actions: [],
          updatedTargetIDs: [],
          reason: `Pull request #${member.number} was retargeted but the new trunk head is unavailable`,
        }
      updates.push({ target, baseRevision: survivingBaseHead })
      actions.push({
        kind: "retarget",
        targetID: target.target_id,
        pullRequestNumber: member.number,
        fromBase: target.base_branch,
        toBase: input.trunk,
        toBaseHead: survivingBaseHead,
      })
      continue
    }
    if (member.baseRefName !== expectedBase) {
      return {
        status: "hold",
        stackID: "database",
        mergedPrefix,
        topPullRequestNumber: input.members.at(-1)?.number,
        actions: [],
        updatedTargetIDs: [],
        reason: `Pull request #${member.number} targets ${member.baseRefName}; expected ${expectedBase}`,
      }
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
        `UPDATE runner_publications SET base_branch=?,updated_at=? WHERE project_directory=? AND target_id=? AND state <> 'published'`,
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

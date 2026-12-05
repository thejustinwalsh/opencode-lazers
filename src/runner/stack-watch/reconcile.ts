import type { Database } from "bun:sqlite"
import type { StackMemberRow } from "./store.ts"

type Member = Pick<
  StackMemberRow,
  "number" | "state" | "mergedAt" | "headRefName" | "headRefOid" | "baseRefName" | "baseRefOid"
>
type Target = { id: string; number: number; branch: string; base: string; head: string }
type Observation = {
  db: Database
  projectDirectory: string
  repository: string
  trunk: string
  trunkHead?: string
  members: readonly Member[]
  now: number
}

export function reconcileStackWatchIn(input: Observation): string | null {
  const { db, members, projectDirectory, repository, trunk, now } = input
  if (!members.length) return "The GitHub stack has no members. Inspect its bound PRs."
  const targets = db
    .query<Target, [string, string, string, number]>(
      `SELECT target_id AS id,branch,base_branch AS base,observed_head AS head,
            json_extract(pull_request_json,'$.number') AS number
     FROM code_review_integration_targets WHERE project_directory=? AND repository=?
       AND json_extract(pull_request_json,'$.number') IN (SELECT value FROM json_each(?))
     LIMIT ?`,
    )
    .all(
      projectDirectory,
      repository,
      JSON.stringify(members.map((member) => member.number)),
      members.length + 1,
    )
  const byNumber = new Map(targets.map((target) => [target.number, target]))
  if (byNumber.size !== targets.length)
    return "Multiple landing targets claim the same PR. Reconcile the task bindings."
  const survivorIndex = members.findIndex((member) => member.state !== "MERGED")
  const survivor = survivorIndex > 0 ? members[survivorIndex] : undefined
  let issue: string | null = null
  for (const member of members) {
    if (member.state === "MERGED" && !member.mergedAt)
      return `Merged pull request #${member.number} has no merge time`
    if (member.state === "CLOSED")
      issue ??= `Pull request #${member.number} is closed without a merge`
    const target = byNumber.get(member.number)
    if (!target) continue
    if (member.headRefName !== target.branch || member.headRefOid !== target.head) {
      issue ??= `Pull request #${member.number} head changed outside the recorded target`
      continue
    }
    if (member.state !== "OPEN") continue
    if (member !== survivor) {
      if (member.baseRefName !== target.base)
        issue ??= `Pull request #${member.number} targets ${member.baseRefName}; expected ${target.base}`
      continue
    }
    if (member.baseRefName !== trunk) {
      issue ??= `Pull request #${member.number} still targets ${member.baseRefName}; wait for GitHub to retarget it to ${trunk} or use the explicit heal control`
      continue
    }
    if (target.base === trunk) continue
    const parent = members[survivorIndex - 1]!
    if (target.base !== parent.headRefName) {
      issue ??= `Pull request #${member.number} has a different planned base. Reconcile its landing target before adopting ${trunk}.`
      continue
    }
    const baseRevision = member.baseRefOid ?? input.trunkHead
    if (!baseRevision) {
      issue ??= `Pull request #${member.number} was retargeted but the new trunk head is unavailable`
      continue
    }
    db.query(
      `UPDATE code_review_integration_targets SET base_branch=?,base_revision=?,updated_at=?
      WHERE project_directory=? AND target_id=?`,
    ).run(trunk, baseRevision, now, projectDirectory, target.id)
    db.query(
      `UPDATE runner_publications SET base_branch=?,updated_at=?
      WHERE project_directory=? AND target_id=? AND state<>'published'`,
    ).run(trunk, now, projectDirectory, target.id)
  }
  return issue
}

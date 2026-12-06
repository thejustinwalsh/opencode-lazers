import { sameObservedPullRequest } from "./pr-identity.ts"
import { randomUUID } from "node:crypto"
import type { Database } from "bun:sqlite"
import type { TaskRepository } from "../../storage.ts"
import { CodeReviewStore } from "../comparisons/store.ts"
import {
  CodeReviewIntegrationPullRequestSchema,
  CodeReviewIntegrationTargetSchema,
  type CodeReviewIntegrationPullRequest,
  type CodeReviewIntegrationTarget,
  CodeReviewReviewPolicySchema,
  type CodeReviewReviewPolicy,
} from "./contract.ts"

type IntegrationTargetRow = {
  target_id: string
  project_id: string
  branch: string
  base_branch: string
  base_revision: string
  remote_name: string | null
  repository: string | null
  landing_task_id: string | null
  merge_policy: "manual" | "auto" | null
  stack_policy: "independent" | "together" | null
  review_policy_json: string | null
  pull_request_json: string | null
  observed_head: string
  created_at: number
  updated_at: number
}

export type StoredIntegrationTarget = {
  target: CodeReviewIntegrationTarget
  observedHead: string
}

export type EffectiveCodeReviewPolicy = {
  mergePolicy: "manual" | "auto" | null
  reviewers: string[]
  requiredJobs: string[]
  humanApprovals: number
}

type IntegrationTargetWrite = {
  projectID: string
  taskIDs: string[]
  branch: string
  baseBranch: string
  baseRevision: string
  expectedHead: string
  currentHead: string
  remote?: string
  repository?: string
  landingTaskID?: string
  mergePolicy?: "manual" | "auto"
  stackPolicy?: "independent" | "together"
  reviewPolicy?: CodeReviewReviewPolicy | null
  /** The branch moved forward from its recorded head; a rewrite needs reconciliation first. */
  advanced?: boolean
  pullRequest?: CodeReviewIntegrationPullRequest | null
  now?: number
}

function pullRequestAddress(
  pullRequest: CodeReviewIntegrationPullRequest,
): { repository: string; number: number } | undefined {
  const url = URL.parse(pullRequest.url)
  if (!url || url.protocol !== "https:" || url.username || url.password) return undefined
  if (url.search || url.hash) return undefined
  const match = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/.exec(url.pathname)
  if (!match) return undefined
  const number = Number(match[3])
  if (!Number.isSafeInteger(number) || number < 1) return undefined
  return {
    repository: `${url.host.toLowerCase()}/${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}`,
    number,
  }
}

export function enrolledPullRequest(
  pullRequest: CodeReviewIntegrationPullRequest,
  repository: string,
): CodeReviewIntegrationPullRequest {
  const address = pullRequestAddress(pullRequest)
  if (!address)
    throw new Error("Enrolled integration targets require a canonical HTTPS pull request URL")
  if (address.repository !== repository.toLowerCase())
    throw new Error("Pull request repository does not match the enrolled integration target")
  if (pullRequest.number !== null && pullRequest.number !== address.number)
    throw new Error("Pull request number does not match its URL")
  return {
    ...pullRequest,
    url: `https://${repository}/pull/${address.number}`,
    number: address.number,
  }
}

type IntegrationTargetReconciliation = {
  targetID: string
  projectID: string
  branch: string
  baseBranch: string
  baseRevision: string
  taskIDs: string[]
  expectedHead: string
  nextHead: string
  now?: number
}

export type IntegrationTargetBaseReplan = {
  targetID: string
  expectedHead: string
  baseBranch: string
  baseRevision: string
  now?: number
}

function assertReconciliationIdentity(
  existing: StoredIntegrationTarget | undefined,
  input: IntegrationTargetReconciliation,
): asserts existing is StoredIntegrationTarget {
  if (!existing)
    throw new Error("Integration target identity changed; re-inspect before reconciliation")
  const identity = existing.target
  const expected = [
    [identity.projectID, input.projectID],
    [identity.branch, input.branch],
    [identity.baseBranch, input.baseBranch],
    [identity.baseRevision, input.baseRevision],
  ] as const
  if (expected.some(([actual, wanted]) => actual !== wanted))
    throw new Error("Integration target identity changed; re-inspect before reconciliation")
}

function assertReconciliationMembership(
  existing: StoredIntegrationTarget,
  taskIDs: string[],
): void {
  const selected = new Set(taskIDs)
  if (
    existing.target.taskIDs.length !== taskIDs.length ||
    existing.target.taskIDs.some((taskID) => !selected.has(taskID))
  )
    throw new Error("Target reconciliation cannot change selected task membership")
}

function assertReconciliationHeads(
  existing: StoredIntegrationTarget,
  input: IntegrationTargetReconciliation,
): void {
  if (existing.observedHead !== input.expectedHead)
    throw new Error("Integration target observed head changed; re-inspect before reconciliation")
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.nextHead))
    throw new Error("Reconciled integration target head must be a full commit ID")
  if (input.expectedHead === input.nextHead)
    throw new Error("Integration target head is already observed; there is no rewrite to reconcile")
}

function taskIDsFor(db: Database, projectDirectory: string, targetID: string): string[] {
  const rows = db
    .query<{ task_id: string }, [string, string]>(
      `SELECT task_id FROM code_review_integration_target_tasks
        WHERE project_directory=? AND target_id=? ORDER BY ordinal,task_id LIMIT 101`,
    )
    .all(projectDirectory, targetID)
  if (rows.length > 100) throw new Error("Integration target exceeds the retained task limit")
  return rows.map((row) => row.task_id)
}

function assertTaskIDsAvailable(
  db: Database,
  projectDirectory: string,
  targetID: string | undefined,
  taskIDs: string[],
): void {
  for (const taskID of taskIDs) {
    const owner = db
      .query<{ target_id: string }, [string, string]>(
        `SELECT target_id FROM code_review_integration_target_tasks
         WHERE project_directory=? AND task_id=?`,
      )
      .get(projectDirectory, taskID)
    if (owner && owner.target_id !== targetID)
      throw new Error(`Task ${taskID} is already bound to another integration target`)
  }
}

function assertNoLiveWritersInTarget(
  db: Database,
  repository: TaskRepository,
  taskIDs: string[],
): void {
  const runnerTables =
    db
      .query<{ count: number }, []>(
        "SELECT count(*) AS count FROM sqlite_master WHERE type='table' AND name IN ('runner_attempts','runner_plans','runner_effects')",
      )
      .get()?.count ?? 0
  if (runnerTables < 2) return
  const liveWriterPredicate =
    runnerTables === 3
      ? `(
           a.state IN ('running','verifying') OR
           (a.state='preparing' AND EXISTS (
             SELECT 1 FROM runner_effects e
             WHERE e.attempt_id=a.id AND e.kind='prompt' AND e.state<>'failed'
               AND json_extract(e.payload,'$.messageID')=a.message_id
           ))
         )`
      : "a.state IN ('running','verifying')"
  const placeholders = taskIDs.map(() => "?").join(",")
  const rows = db
    .query<{ task_id: string; attempt_id: string }, [string, ...string[]]>(
      `SELECT a.task_id,a.id AS attempt_id
       FROM runner_attempts a JOIN runner_plans p ON p.id=a.plan_id
       WHERE p.project_directory=? AND a.task_id IN (${placeholders})
         AND ${liveWriterPredicate}
       LIMIT 2`,
    )
    .all(repository.projectDirectory, ...taskIDs)
  if (rows.length > 1) throw new Error("Cannot enroll multiple live task writers in one PR target")
}

function insertTargetTasks(
  db: Database,
  projectDirectory: string,
  targetID: string,
  taskIDs: string[],
  ordinalStart = 0,
): void {
  const insert = db.query(
    `INSERT INTO code_review_integration_target_tasks(project_directory,target_id,task_id,ordinal)
     VALUES(?,?,?,?)`,
  )
  taskIDs.forEach((taskID, index) =>
    insert.run(projectDirectory, targetID, taskID, ordinalStart + index),
  )
}

function assertTargetCanExtend(
  existing: StoredIntegrationTarget,
  input: IntegrationTargetWrite,
): void {
  if (
    existing.target.projectID !== input.projectID ||
    existing.target.baseBranch !== input.baseBranch ||
    existing.target.baseRevision !== input.baseRevision
  )
    throw new Error("Integration branch is already bound to a different project or base")
  if (
    input.remote !== undefined &&
    existing.target.remote != null &&
    existing.target.remote !== input.remote
  )
    throw new Error("Integration target is already bound to a different Git remote")
  if (
    input.repository !== undefined &&
    existing.target.repository != null &&
    existing.target.repository !== input.repository
  )
    throw new Error("Integration target is already bound to a different repository")
  if (
    input.landingTaskID !== undefined &&
    existing.target.landingTaskID != null &&
    existing.target.landingTaskID !== input.landingTaskID
  )
    throw new Error("Integration target already has a different landing task")
  if (
    input.mergePolicy !== undefined &&
    existing.target.mergePolicy != null &&
    existing.target.mergePolicy !== input.mergePolicy
  )
    throw new Error("Integration target already has a different merge policy")
  if (
    input.stackPolicy !== undefined &&
    existing.target.stackPolicy != null &&
    existing.target.stackPolicy !== input.stackPolicy
  )
    throw new Error("Integration target already has a different stack policy")
  if (
    input.reviewPolicy !== undefined &&
    JSON.stringify(existing.target.reviewPolicy ?? null) !== JSON.stringify(input.reviewPolicy)
  )
    throw new Error("Integration target already has a different review policy")
  if (existing.observedHead !== input.expectedHead && !input.advanced)
    throw new Error("Integration target is stale; its recorded head was rewritten")
}

function addTargetTasks(
  db: Database,
  repository: TaskRepository,
  target: CodeReviewIntegrationTarget,
  taskIDs: string[],
): string[] {
  const newTaskIDs = taskIDs.filter((taskID) => !target.taskIDs.includes(taskID))
  assertTaskIDsAvailable(db, repository.projectDirectory, target.id, newTaskIDs)
  insertTargetTasks(db, repository.projectDirectory, target.id, newTaskIDs, target.taskIDs.length)
  return newTaskIDs
}

function updateTarget(
  db: Database,
  repository: TaskRepository,
  existing: StoredIntegrationTarget,
  input: IntegrationTargetWrite,
  newTaskIDs: string[],
  now: number,
): void {
  const { target } = existing
  const suppliedPR = input.pullRequest === undefined ? target.pullRequest : input.pullRequest
  const nextRemote = target.remote ?? input.remote ?? null
  const nextRepository = target.repository ?? input.repository ?? null
  const nextLandingTaskID = target.landingTaskID ?? input.landingTaskID ?? null
  const nextMergePolicy = target.mergePolicy ?? input.mergePolicy ?? null
  const nextStackPolicy = target.stackPolicy ?? input.stackPolicy ?? null
  const nextReviewPolicy = target.reviewPolicy ?? input.reviewPolicy ?? null
  const nextPullRequest =
    suppliedPR && nextRepository ? enrolledPullRequest(suppliedPR, nextRepository) : suppliedPR
  if (target.pullRequest && nextRepository) {
    const original = enrolledPullRequest(target.pullRequest, nextRepository)
    if (
      !nextPullRequest ||
      original.id !== nextPullRequest.id ||
      original.number !== nextPullRequest.number
    )
      throw new Error("Integration target is already bound to a different pull request")
  }
  if (nextPullRequest && nextRepository)
    assertPullRequestAvailable(
      db,
      repository.projectDirectory,
      target.id,
      nextPullRequest,
      nextRepository,
    )
  else if (nextPullRequest)
    assertPullRequestAvailable(db, repository.projectDirectory, target.id, nextPullRequest)
  const changed =
    newTaskIDs.length > 0 ||
    JSON.stringify(nextPullRequest) !== JSON.stringify(target.pullRequest) ||
    nextRemote !== (target.remote ?? null) ||
    nextRepository !== (target.repository ?? null) ||
    nextLandingTaskID !== (target.landingTaskID ?? null) ||
    nextMergePolicy !== (target.mergePolicy ?? null) ||
    nextStackPolicy !== (target.stackPolicy ?? null) ||
    JSON.stringify(nextReviewPolicy) !== JSON.stringify(target.reviewPolicy ?? null)
  if (!changed) return
  db.query(
    `UPDATE code_review_integration_targets SET remote_name=?,repository=?,landing_task_id=?,merge_policy=?,stack_policy=?,review_policy_json=?,pull_request_json=?,updated_at=?
     WHERE project_directory=? AND target_id=? AND observed_head=?`,
  ).run(
    nextRemote,
    nextRepository,
    nextLandingTaskID,
    nextMergePolicy,
    nextStackPolicy,
    nextReviewPolicy ? JSON.stringify(CodeReviewReviewPolicySchema.parse(nextReviewPolicy)) : null,
    nextPullRequest ? JSON.stringify(nextPullRequest) : null,
    now,
    repository.projectDirectory,
    target.id,
    existing.observedHead,
  )
}

function extendTargetIn(
  db: Database,
  repository: TaskRepository,
  existing: StoredIntegrationTarget,
  input: IntegrationTargetWrite,
  now: number,
): { target: CodeReviewIntegrationTarget; created: false } {
  assertTargetCanExtend(existing, input)
  if (input.remote || input.repository || existing.target.remote || existing.target.repository)
    assertNoLiveWritersInTarget(db, repository, [
      ...new Set([...existing.target.taskIDs, ...input.taskIDs]),
    ])
  const newTaskIDs = addTargetTasks(db, repository, existing.target, input.taskIDs)
  updateTarget(db, repository, existing, input, newTaskIDs, now)
  return {
    target: targetByIDIn(db, repository, existing.target.id)!.target,
    created: false,
  }
}

function createTargetIn(
  db: Database,
  repository: TaskRepository,
  input: IntegrationTargetWrite,
  now: number,
): { target: CodeReviewIntegrationTarget; created: true } {
  assertTaskIDsAvailable(db, repository.projectDirectory, undefined, input.taskIDs)
  if (input.remote || input.repository) assertNoLiveWritersInTarget(db, repository, input.taskIDs)
  const targetID = randomUUID()
  const suppliedPR = input.pullRequest
    ? CodeReviewIntegrationPullRequestSchema.parse(input.pullRequest)
    : null
  const pullRequest =
    suppliedPR && input.repository ? enrolledPullRequest(suppliedPR, input.repository) : suppliedPR
  if (pullRequest && input.repository)
    assertPullRequestAvailable(
      db,
      repository.projectDirectory,
      targetID,
      pullRequest,
      input.repository,
    )
  else if (pullRequest)
    assertPullRequestAvailable(db, repository.projectDirectory, targetID, pullRequest)
  db.query(
    `INSERT INTO code_review_integration_targets(
       project_directory,target_id,project_id,branch,base_branch,base_revision,
       remote_name,repository,landing_task_id,merge_policy,stack_policy,review_policy_json,
       pull_request_json,observed_head,created_at,updated_at
     ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    repository.projectDirectory,
    targetID,
    input.projectID,
    input.branch,
    input.baseBranch,
    input.baseRevision,
    input.remote ?? null,
    input.repository ?? null,
    input.landingTaskID ?? null,
    input.mergePolicy ?? (input.landingTaskID ? "manual" : null),
    input.stackPolicy ?? (input.landingTaskID ? "independent" : null),
    input.reviewPolicy
      ? JSON.stringify(CodeReviewReviewPolicySchema.parse(input.reviewPolicy))
      : null,
    pullRequest ? JSON.stringify(pullRequest) : null,
    input.currentHead,
    now,
    now,
  )
  insertTargetTasks(db, repository.projectDirectory, targetID, input.taskIDs)
  return { target: targetByIDIn(db, repository, targetID)!.target, created: true }
}

function targetByIDIn(
  db: Database,
  repository: TaskRepository,
  targetID: string,
): StoredIntegrationTarget | undefined {
  const row = db
    .query<IntegrationTargetRow, [string, string]>(
      `SELECT target_id,project_id,branch,base_branch,base_revision,
              remote_name,repository,landing_task_id,merge_policy,stack_policy,review_policy_json,pull_request_json,
              observed_head,created_at,updated_at
       FROM code_review_integration_targets WHERE project_directory=? AND target_id=?`,
    )
    .get(repository.projectDirectory, targetID)
  if (!row) return undefined
  return {
    target: CodeReviewIntegrationTargetSchema.parse({
      id: row.target_id,
      projectID: row.project_id,
      taskIDs: taskIDsFor(db, repository.projectDirectory, targetID),
      branch: row.branch,
      baseBranch: row.base_branch,
      baseRevision: row.base_revision,
      remote: row.remote_name,
      repository: row.repository,
      landingTaskID: row.landing_task_id,
      mergePolicy: row.merge_policy,
      stackPolicy: row.stack_policy,
      reviewPolicy: row.review_policy_json
        ? CodeReviewReviewPolicySchema.parse(JSON.parse(row.review_policy_json))
        : null,
      pullRequest: row.pull_request_json ? JSON.parse(row.pull_request_json) : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }),
    observedHead: row.observed_head,
  }
}

function targetByBranchIn(
  db: Database,
  repository: TaskRepository,
  branch: string,
): StoredIntegrationTarget | undefined {
  const row = db
    .query<{ target_id: string }, [string, string]>(
      `SELECT target_id FROM code_review_integration_targets
       WHERE project_directory=? AND branch=?`,
    )
    .get(repository.projectDirectory, branch)
  return row ? targetByIDIn(db, repository, row.target_id) : undefined
}

export class CodeReviewIntegrationTargetStore {
  constructor(readonly repository: TaskRepository) {
    new CodeReviewStore(repository)
  }

  target(targetID: string): StoredIntegrationTarget | undefined {
    return this.repository.read((db) => targetByIDIn(db, this.repository, targetID))
  }

  readReviewPolicy(targetID: string): EffectiveCodeReviewPolicy | undefined {
    const target = this.target(targetID)?.target
    if (!target) return undefined
    return {
      mergePolicy: target.mergePolicy ?? null,
      reviewers: target.reviewPolicy?.requiredReviewers ?? [],
      requiredJobs: target.reviewPolicy?.requiredChecks ?? [],
      humanApprovals: target.reviewPolicy?.requiredHumanApprovals ?? 0,
    }
  }

  targetIn(db: Database, targetID: string): StoredIntegrationTarget | undefined {
    return targetByIDIn(db, this.repository, targetID)
  }

  bindPullRequestIn(
    db: Database,
    targetID: string,
    observed: CodeReviewIntegrationPullRequest,
    now = Date.now(),
  ): CodeReviewIntegrationTarget {
    const existing = this.targetIn(db, targetID)?.target
    if (!existing?.repository) throw new Error("The enrolled integration target is unavailable")
    const next = enrolledPullRequest(
      CodeReviewIntegrationPullRequestSchema.parse(observed),
      existing.repository,
    )
    const current = existing.pullRequest
    if (current && !sameObservedPullRequest(current, next, existing.repository))
      throw new Error("Integration target is already bound to a different pull request")
    assertPullRequestAvailable(
      db,
      this.repository.projectDirectory,
      targetID,
      next,
      existing.repository,
    )
    db.query(
      `UPDATE code_review_integration_targets SET pull_request_json=?,updated_at=?
              WHERE project_directory=? AND target_id=?`,
    ).run(JSON.stringify(next), now, this.repository.projectDirectory, targetID)
    return { ...existing, pullRequest: next, updatedAt: now }
  }

  targetForTask(taskID: string): StoredIntegrationTarget | undefined {
    return this.repository.read((db) => {
      const row = db
        .query<{ target_id: string }, [string, string]>(
          `SELECT target_id FROM code_review_integration_target_tasks
           WHERE project_directory=? AND task_id=?`,
        )
        .get(this.repository.projectDirectory, taskID)
      return row ? targetByIDIn(db, this.repository, row.target_id) : undefined
    })
  }

  targetByBranch(branch: string): StoredIntegrationTarget | undefined {
    return this.repository.read((db) => targetByBranchIn(db, this.repository, branch))
  }

  createOrExtendIn(
    db: Database,
    input: IntegrationTargetWrite,
  ): { target: CodeReviewIntegrationTarget; created: boolean } {
    if (input.expectedHead !== input.currentHead)
      throw new Error("Integration target head changed; re-inspect before updating it")
    const existing = targetByBranchIn(db, this.repository, input.branch)
    const deliveryRepository = existing?.target.repository ?? input.repository
    if (deliveryRepository)
      assertDeliveryBranchAvailable(
        db,
        this.repository.projectDirectory,
        existing?.target.id ?? "",
        deliveryRepository,
        input.branch,
      )
    const now = input.now ?? Date.now()
    return existing
      ? extendTargetIn(db, this.repository, existing, input, now)
      : createTargetIn(db, this.repository, input, now)
  }

  advanceObservedHeadIn(
    db: Database,
    targetID: string,
    expectedHead: string,
    nextHead: string,
    now = Date.now(),
  ): CodeReviewIntegrationTarget {
    const result = db
      .query(
        `UPDATE code_review_integration_targets SET observed_head=?,updated_at=?
         WHERE project_directory=? AND target_id=? AND observed_head=?`,
      )
      .run(nextHead, now, this.repository.projectDirectory, targetID, expectedHead)
    if (result.changes !== 1)
      throw new Error("Integration target observed head changed; re-inspect before recording")
    return targetByIDIn(db, this.repository, targetID)!.target
  }

  reconcileObservedHeadIn(
    db: Database,
    input: IntegrationTargetReconciliation,
  ): CodeReviewIntegrationTarget {
    const existing = targetByIDIn(db, this.repository, input.targetID)
    assertReconciliationIdentity(existing, input)
    assertReconciliationMembership(existing, input.taskIDs)
    assertReconciliationHeads(existing, input)
    const updated = db
      .query(
        `UPDATE code_review_integration_targets SET observed_head=?,updated_at=?
         WHERE project_directory=? AND target_id=? AND observed_head=?`,
      )
      .run(
        input.nextHead,
        input.now ?? Date.now(),
        this.repository.projectDirectory,
        input.targetID,
        input.expectedHead,
      )
    if (updated.changes !== 1)
      throw new Error("Integration target observed head changed; re-inspect before reconciliation")
    return targetByIDIn(db, this.repository, input.targetID)!.target
  }

  replanBaseIn(db: Database, input: IntegrationTargetBaseReplan): CodeReviewIntegrationTarget {
    const existing = targetByIDIn(db, this.repository, input.targetID)
    if (!existing) throw new Error("Integration target is unavailable")
    if (existing.observedHead !== input.expectedHead)
      throw new Error("Integration target reviewed head changed; re-inspect before replanning")
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(input.baseRevision))
      throw new Error("Replanned base must be a full commit ID")
    if (
      existing.target.baseBranch === input.baseBranch &&
      existing.target.baseRevision === input.baseRevision
    )
      throw new Error("Integration target base is already current")
    assertNoLiveWritersInTarget(db, this.repository, existing.target.taskIDs)
    const changed = db
      .query(
        `UPDATE code_review_integration_targets
         SET base_branch=?,base_revision=?,updated_at=?
         WHERE project_directory=? AND target_id=? AND observed_head=?`,
      )
      .run(
        input.baseBranch,
        input.baseRevision,
        input.now ?? Date.now(),
        this.repository.projectDirectory,
        input.targetID,
        input.expectedHead,
      )
    if (changed.changes !== 1)
      throw new Error("Integration target changed while replanning; re-inspect before retrying")
    return targetByIDIn(db, this.repository, input.targetID)!.target
  }
}

export function assertDeliveryBranchAvailable(
  db: Database,
  project: string,
  targetID: string,
  repository: string,
  branch: string,
): void {
  if (
    db
      .query(
        `SELECT 1 FROM code_review_integration_targets
    WHERE repository=? COLLATE NOCASE AND branch=? AND NOT (project_directory=? AND target_id=?) LIMIT 1`,
      )
      .get(repository, branch, project, targetID)
  )
    throw new Error("Another landing task owns this GitHub repository and head branch")
}

export function assertPullRequestAvailable(
  db: Database,
  projectDirectory: string,
  targetID: string,
  pullRequest: CodeReviewIntegrationPullRequest,
  enrolledRepository?: string,
) {
  if (enrolledRepository) {
    const enrolled = enrolledPullRequest(pullRequest, enrolledRepository)
    const address = pullRequestAddress(enrolled)!
    const duplicate = db
      .query<{ one: number }, [string, string, string, string, number, string]>(
        `SELECT 1 AS one FROM code_review_integration_targets
         WHERE repository=? COLLATE NOCASE
           AND NOT (project_directory=? AND target_id=?)
           AND pull_request_json IS NOT NULL
           AND (
             lower(json_extract(pull_request_json,'$.url'))=? OR
             CAST(json_extract(pull_request_json,'$.number') AS INTEGER)=? OR
             json_extract(pull_request_json,'$.id')=?
           ) LIMIT 1`,
      )
      .get(
        enrolledRepository,
        projectDirectory,
        targetID,
        `https://${enrolledRepository.toLowerCase()}/pull/${address.number}`,
        address.number,
        enrolled.id,
      )
    if (duplicate)
      throw new Error("Pull request is already associated with another integration target")
  }
  const duplicate = db
    .query<{ target_id: string }, [string, string, string, string]>(
      `SELECT target_id FROM code_review_integration_targets
       WHERE project_directory=? AND target_id<>? AND pull_request_json IS NOT NULL
         AND (json_extract(pull_request_json,'$.url')=? OR
              json_extract(pull_request_json,'$.id')=?)`,
    )
    .get(projectDirectory, targetID, pullRequest.url, pullRequest.id)
  if (duplicate)
    throw new Error("Pull request is already associated with another integration target")
}

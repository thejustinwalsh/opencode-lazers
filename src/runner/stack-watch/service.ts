import { randomUUID } from "node:crypto"
import type { TaskRepository } from "../../storage.ts"
import {
  appendStack,
  linkStack,
  observeStack,
  type StackObservation as HostObservation,
  type StackSnapshot,
  type StackWatchInput as HostWatchInput,
} from "./host.ts"
import {
  StackWatchStore,
  type StackMemberRow,
  type StackWatchInput,
  type StackWatchRow,
} from "./store.ts"
import type { PublicationResult, PublicationRow } from "../publication/store.ts"
import { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"

export type StackObservationMember = Omit<StackMemberRow, "watchID" | "observedAt">
export type StackWatchHost = {
  observeStack(input: HostWatchInput, signal?: AbortSignal): Promise<HostObservation>
  linkStack?: typeof linkStack
  appendStack?: typeof appendStack
}
export type StackWatchServiceOptions = {
  repository: TaskRepository
  host: StackWatchHost
  directory: string
  now?: () => number
  leaseMs?: number
  timeoutMs?: number
  batchSize?: number
  wake?: (delayMs: number) => void
  owner?: string
}

function requireImmediateParent(
  snapshot: StackSnapshot,
  parentPullRequest: number,
  childPullRequest: number,
): boolean {
  const parentIndex = snapshot.members.findIndex((member) => member.number === parentPullRequest)
  if (parentIndex < 0)
    throw new Error(
      `The reviewed parent PR #${parentPullRequest} is not in the observed GitHub stack; inspect the parent target before retrying`,
    )
  const childIndex = snapshot.members.findIndex((member) => member.number === childPullRequest)
  if (childIndex >= 0) {
    const parent = snapshot.members[parentIndex]
    const child = snapshot.members[childIndex]
    if (!parent || !child)
      throw new Error("The observed stack membership changed; inspect and retry")
    if (childIndex !== parentIndex + 1)
      throw new Error(
        `The child PR #${childPullRequest} is not immediately above reviewed parent PR #${parentPullRequest}; reconcile the stack before retrying`,
      )
    const mergedPrefix = snapshot.members
      .slice(0, childIndex)
      .every((member) => member.state === "MERGED")
    if (child.base !== parent.branch && !(child.base === snapshot.trunk && mergedPrefix))
      throw new Error(
        `The child PR #${childPullRequest} does not target reviewed parent PR #${parentPullRequest}; reconcile the stack before retrying`,
      )
    return true
  }
  if (parentIndex !== snapshot.members.length - 1)
    throw new Error(
      `The reviewed parent PR #${parentPullRequest} is not the current stack top; wait for or reconcile the intervening PR before retrying`,
    )
  const parent = snapshot.members[parentIndex]!
  if (parent.state !== "OPEN")
    throw new Error(
      `The reviewed parent PR #${parentPullRequest} is ${parent.state.toLowerCase()}; heal its target or reconcile the deleted branch before publishing the child`,
    )
  return false
}

export class StackWatchService {
  readonly store: StackWatchStore
  private readonly now: () => number
  private readonly owner: string
  private readonly leaseMs: number
  private readonly timeoutMs: number
  private readonly batchSize: number
  private running: Promise<number> | undefined
  private stopped = false
  private readonly targets: CodeReviewIntegrationTargetStore

  constructor(private readonly options: StackWatchServiceOptions) {
    this.store = new StackWatchStore(options.repository)
    this.now = options.now ?? Date.now
    this.owner = options.owner ?? `stack-watch-${randomUUID()}`
    this.leaseMs = options.leaseMs ?? 120_000
    this.timeoutMs = options.timeoutMs ?? 30_000
    this.batchSize = options.batchSize ?? 2
    this.targets = new CodeReviewIntegrationTargetStore(options.repository)
    this.options.wake?.(0)
  }

  async enrollPublished(
    row: PublicationRow,
    result: PublicationResult,
  ): Promise<StackWatchRow | undefined> {
    const child = this.targets.target(row.targetID)?.target
    if (!child?.repository || !child.remote) return
    const parentID = this.reviewedParentTask(row)
    if (!parentID) return
    const parent = this.targets.targetForTask(parentID)?.target
    if (
      !parent?.pullRequest?.number ||
      parent.repository !== child.repository ||
      parent.remote !== child.remote
    )
      throw new Error("The reviewed parent PR must be published before linking the child")
    const input = {
      directory: row.projectDirectory,
      remote: child.remote,
      repository: child.repository,
    }
    const observed = await this.options.host.observeStack({
      ...input,
      pullRequest: parent.pullRequest.number,
    })
    let snapshot: StackSnapshot
    if (observed.status === "observed") {
      const present = requireImmediateParent(
        observed.snapshot,
        parent.pullRequest.number,
        result.pullRequestNumber,
      )
      if (present) snapshot = observed.snapshot
      else {
        if (!this.options.host.appendStack)
          throw new Error("Stack host cannot append a published PR")
        snapshot = await this.options.host.appendStack({
          ...input,
          stackNumber: observed.snapshot.stackNumber,
          pullRequests: [result.pullRequestNumber],
          expectedMembers: observed.snapshot.members.map((member) => member.number),
        })
        if (!requireImmediateParent(snapshot, parent.pullRequest.number, result.pullRequestNumber))
          throw new Error("The appended child PR was not present in the confirmed GitHub stack")
      }
    } else if (observed.reason.includes("No GitHub stack contains")) {
      if (!this.options.host.linkStack) throw new Error("Stack host cannot link a published PR")
      try {
        snapshot = await this.options.host.linkStack({
          ...input,
          parentPullRequest: parent.pullRequest.number,
          childPullRequest: result.pullRequestNumber,
        })
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        throw new Error(
          `Could not enroll child PR #${result.pullRequestNumber} with reviewed parent PR #${parent.pullRequest.number}; reconcile the parent if it was merged or its branch was deleted: ${reason}`,
        )
      }
      if (!requireImmediateParent(snapshot, parent.pullRequest.number, result.pullRequestNumber))
        throw new Error("The linked child PR was not present in the confirmed GitHub stack")
    } else throw new Error(observed.reason)
    const watchInput = {
      projectDirectory: row.projectDirectory,
      remote: child.remote,
      repository: child.repository,
      stackNumber: snapshot.stackNumber,
    }
    this.enroll({
      ...watchInput,
      taskID: parentID,
      targetID: parent.id,
      pullRequestNumber: parent.pullRequest.number,
    })
    return this.enroll({
      ...watchInput,
      taskID: row.taskID,
      targetID: row.targetID,
      pullRequestNumber: result.pullRequestNumber,
    })
  }

  private reviewedParentTask(row: PublicationRow): string | undefined {
    return this.options.repository.read(
      (db) =>
        db
          .query<{ parent: string }, [string, string]>(
            `SELECT parent_task_id AS parent FROM runner_reviewed_parent_refs
         WHERE project_directory=? AND child_task_id=? LIMIT 1`,
          )
          .get(row.projectDirectory, row.taskID)?.parent,
    )
  }

  enroll(input: StackWatchInput) {
    const row = this.store.enroll(input, this.now())
    this.options.wake?.(0)
    return row
  }

  async tick(): Promise<number> {
    if (this.stopped) return 0
    if (this.running) return this.running
    this.running = this.run()
    try {
      return await this.running
    } finally {
      this.running = undefined
    }
  }

  private async run(): Promise<number> {
    const rows = this.store.due(this.owner, this.now(), this.leaseMs, this.batchSize)
    await Promise.all(rows.map((row) => this.poll(row)))
    const next = this.store.nextWakeAt()
    if (!this.stopped && next !== undefined) this.options.wake?.(Math.max(0, next - this.now()))
    return rows.length
  }

  private async poll(row: StackWatchRow): Promise<void> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const result = await this.options.host.observeStack(
        {
          directory: this.options.directory,
          remote: row.remote,
          repository: row.repository,
          stackNumber: row.stackNumber,
        },
        controller.signal,
      )
      if (result.status !== "observed") throw new Error(result.reason)
      this.store.recordObserved(
        this.owner,
        row.id,
        result.snapshot.members.map((member) => ({
          watchID: row.id,
          number: member.number,
          state: member.state,
          mergedAt: member.mergedAt,
          headRefName: member.branch,
          headRefOid: member.head,
          baseRefName: member.base,
          baseRefOid: member.baseHead ?? null,
          observedAt: this.now(),
        })),
        this.now(),
        { trunk: result.snapshot.trunk, trunkHead: result.snapshot.trunkHead },
      )
    } catch (error) {
      this.store.recordFailure(this.owner, row.id, error, this.now())
    } finally {
      clearTimeout(timer)
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    const running = this.running
    if (running) await running
  }
}

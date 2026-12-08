import type { PrDeliveryRow } from "../runner/pr-delivery/store.ts"
import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import { z } from "zod"
import type { Plugin } from "@opencode/plugin/effect"
import { currentAgentID } from "../agents/names.ts"
import { CodeReviewIntegrationTargetStore } from "../code-review/integrations/target-store.ts"
import type { TaskRepository } from "../storage.ts"
import {
  mergeStack,
  observePullRequest,
  observeStack,
  type StackHostCommand,
  type StackSnapshot,
  stackHostCommand,
} from "../runner/stack-watch/host.ts"
import { healStackSurvivor } from "../runner/stack-watch/heal.ts"
import {
  StackWatchStore,
  type StackMergeClaim,
  type StackWatchRow,
} from "../runner/stack-watch/store.ts"
import type { StackReviewGate } from "./stack-review-gate.ts"
import { feedbackResponses } from "../runner/pr-delivery/feedback-responses.ts"
import { readReviewConversation } from "../runner/pr-delivery/github-review.ts"
import { acknowledgePrFeedback } from "../runner/pr-delivery/review-watch.ts"
import type { PrReviewActionLease } from "../runner/pr-delivery/review-watch.ts"
import {
  markAutoMergeStackSubmittedIn,
  recordAutoMergeStackAttemptsIn,
} from "../runner/pr-delivery/auto-merge-attention.ts"

const targetSelection = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("whole") }),
  z.strictObject({
    kind: z.literal("prefix"),
    through: z
      .number()
      .int()
      .positive()
      .describe("The highest PR number included in the merge prefix."),
  }),
])

export const StackControlInput = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("comment-triage-history"),
    taskID: z.uuid(),
    before: z.int().positive().optional(),
  }),
  z.strictObject({ action: z.literal("inspect"), taskID: z.uuid() }),
  z.strictObject({
    action: z.literal("acknowledge-feedback"),
    taskID: z.uuid(),
    actionID: z.string().trim().min(1).max(256),
    responses: feedbackResponses,
  }),
  z.strictObject({ action: z.literal("select"), taskID: z.uuid(), selection: targetSelection }),
  z.strictObject({
    action: z.literal("hold"),
    taskID: z.uuid(),
    reason: z.string().trim().min(1),
    confirmedMergeFailed: z
      .literal(true)
      .optional()
      .describe(
        "Only after the operator confirms the prior request has failed or was cancelled on GitHub and is no longer queued.",
      ),
  }),
  z.strictObject({
    action: z.literal("merge"),
    taskID: z.uuid(),
    mergeMethod: z.enum(["merge", "squash", "rebase"]),
    authorized: z.literal(true).describe("Explicit Architect authorization for this merge."),
    actionID: z.string().trim().min(1).max(256).optional(),
  }),
  z.strictObject({
    action: z.literal("heal"),
    taskID: z.uuid(),
    authorized: z.literal(true).describe("Explicit Architect authorization for this base update."),
  }),
  z.strictObject({
    action: z.literal("replan"),
    taskID: z.uuid(),
    authorized: z
      .literal(true)
      .describe(
        "Explicit Architect authorization to adopt the currently observed PR base after rechecking it.",
      ),
    reviewedHead: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i),
    baseBranch: z.string().trim().min(1),
    baseRevision: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i),
  }),
])
export type StackControlInput = z.infer<typeof StackControlInput>
export type StackSelection = z.infer<typeof targetSelection>

type StackInspectionFields = {
  targetID: string
  selectedTrunk: string | null
  selectedUpper: number | null
  selected: StackSelection | null
  mergePolicy: "manual" | "auto" | null | undefined
  stackPolicy: "independent" | "together" | null | undefined
  claim: StackMergeClaim | undefined
}

export type StackInspection =
  | (StackInspectionFields & { kind: "stack"; snapshot: StackSnapshot })
  | (StackInspectionFields & {
      kind: "standalone"
      pullRequest: Awaited<ReturnType<typeof observePullRequest>>
    })

export type StackMergeResult = {
  targetID: string
  selection: StackSelection
  status: "started" | "queued" | "merged"
  submittedMembers: Array<{ number: number; head: string }>
  snapshot?: StackSnapshot
}

/** Resolve the exact inclusive set a prefix merge is allowed to request. */
export function selectedStackMembers(snapshot: StackSnapshot, selection: StackSelection): number[] {
  const index =
    selection.kind === "whole"
      ? snapshot.members.length - 1
      : snapshot.members.findIndex((member) => member.number === selection.through)
  if (index < 0) throw new Error("Choose an open upper PR in this stack")
  const members = snapshot.members.slice(0, index + 1)
  if (members.at(-1)?.state !== "OPEN" || members.some((member) => member.state === "CLOSED"))
    throw new Error(
      "The selected upper PR must be open and the prefix cannot contain a closed unmerged PR",
    )
  return members.map((member) => member.number)
}

export type StackControlResult =
  | { status: "comment-triage-history"; rows: Record<string, unknown>[] }
  | { status: "inspected"; stack: StackInspection }
  | {
      status: "feedback-acknowledged"
      taskID: string
      actionID: string
      threadsToResolve: string[]
    }
  | { status: "selected"; stack: StackInspection }
  | { status: "replanned"; stack: StackInspection }
  | { status: "held"; taskID: string; reason: string }
  | { status: "merge-requested"; merge: StackMergeResult }
  | { status: "healed"; taskID: string; targetID: string; snapshot: StackSnapshot }
  | { status: "unavailable"; reason: string; standalone?: true }

type Caller = { sessionID: string; reviewActionLease?: PrReviewActionLease }
type CurrentMembership =
  | { kind: "stack"; snapshot: StackSnapshot }
  | { kind: "standalone"; pullRequest: Awaited<ReturnType<typeof observePullRequest>> }

export type StackTaskReconciler = (
  targetID: string,
  signal?: AbortSignal,
) => Promise<
  Pick<PrDeliveryRow, "state" | "currentHead" | "currentBaseBranch" | "currentBaseRevision">
>
export type StackTaskReplanner = (input: {
  targetID: string
  expectedHead: string
  baseBranch: string
  baseRevision: string
}) => Promise<unknown>

/** Runtime-owned stack controls bound to the task's enrolled landing target. */
export class StackControls {
  private readonly targets: CodeReviewIntegrationTargetStore
  private readonly watches: StackWatchStore

  constructor(
    private readonly repository: TaskRepository,
    private readonly projectID: string,
    private readonly directory: string,
    private readonly command?: StackHostCommand,
    private readonly wake?: () => void,
    private readonly reconcileTaskPR?: StackTaskReconciler,
    private readonly replanTaskPR?: StackTaskReplanner,
    private readonly reviewGate?: StackReviewGate,
  ) {
    this.targets = new CodeReviewIntegrationTargetStore(repository)
    this.watches = new StackWatchStore(repository)
  }

  async call(input: StackControlInput, caller: Caller): Promise<StackControlResult> {
    const actionLease = caller.reviewActionLease
    const signal = actionLease?.signal
    actionLease?.assertCurrent()
    const storedTarget = this.targets.targetForTask(input.taskID)
    const target = storedTarget?.target
    if (!target || target.projectID !== this.projectID)
      return {
        status: "unavailable",
        reason: "The task has no enrolled landing target in this project.",
      }
    if (!target.repository || !target.remote || !target.pullRequest?.number)
      return {
        status: "unavailable",
        reason: "Publish and bind the task's PR before using stack controls.",
      }
    if (input.action === "comment-triage-history") {
      const rows = this.repository.read((db) =>
        db
          .query<Record<string, unknown>, [string, string, number]>(
            `SELECT rowid AS cursor,pr,head,created_at AS judgedAt,cutoff,items,brief AS excerpt,scores,decision,reason,architect_response AS architectResponse FROM runner_pr_comment_decisions WHERE project_directory=? AND repository=? AND rowid<? ORDER BY rowid DESC LIMIT 12`,
          )
          .all(
            this.repository.projectDirectory,
            target.repository!,
            input.before ?? Number.MAX_SAFE_INTEGER,
          ),
      )
      return {
        status: "comment-triage-history",
        rows: rows.map((row) => ({
          ...row,
          items: JSON.parse(String(row.items)),
          scores: row.scores ? JSON.parse(String(row.scores)) : null,
        })),
      }
    }
    if (input.action === "acknowledge-feedback") {
      try {
        const [host, owner, name] = target.repository.split("/")
        if (!host || !owner || !name) throw new Error("The task has an invalid GitHub repository.")
        const pr = target.pullRequest.number
        const facts = await readReviewConversation({
          command: this.command ?? stackHostCommand,
          directory: this.directory,
          host,
          owner,
          name,
          pullRequestNumber: pr,
        })
        const threadsToResolve = acknowledgePrFeedback(this.repository, target.id, input.actionID, {
          answers: input.responses,
          facts,
          repository: target.repository,
          pr,
        })
        this.wake?.()
        return {
          status: "feedback-acknowledged",
          threadsToResolve,
          taskID: input.taskID,
          actionID: input.actionID,
        }
      } catch (error) {
        return {
          status: "unavailable",
          reason: error instanceof Error ? error.message : String(error),
        }
      }
    }
    if (input.action === "hold") {
      try {
        if (!input.confirmedMergeFailed)
          await this.resolveLandedClaim(target.id, target.remote, target.repository)
        this.watches.clearSelection(
          this.repository.projectDirectory,
          target.id,
          input.confirmedMergeFailed,
        )
        return { status: "held", taskID: input.taskID, reason: input.reason }
      } catch (error) {
        return {
          status: "unavailable",
          reason: error instanceof Error ? error.message : String(error),
        }
      }
    }
    if (input.action !== "replan") {
      const reconciliation = await this.reconcileTaskPR?.(target.id, signal)
      actionLease?.assertCurrent()
      if (
        input.action === "merge" &&
        reconciliation &&
        typeof reconciliation === "object" &&
        "state" in reconciliation &&
        reconciliation.state === "reconcile"
      )
        return {
          status: "unavailable",
          reason: "The PR base or reviewed range still requires reconciliation before merging.",
        }
    }
    const pullRequestNumber = target.pullRequest.number
    let initialWatch = this.watches.readForTarget(this.repository.projectDirectory, target.id)
    let membership: CurrentMembership | undefined
    try {
      membership = await this.observeMembership(
        target.remote,
        target.repository,
        pullRequestNumber,
        signal,
      )
      actionLease?.assertCurrent()
    } catch (error) {
      return {
        status: "unavailable",
        reason: error instanceof Error ? error.message : String(error),
      }
    }
    if (!initialWatch) {
      if (!membership) return { status: "unavailable", reason: "The PR membership is unavailable." }
      if (membership.kind === "standalone") {
        if (input.action === "inspect")
          return {
            status: "inspected",
            stack: this.standaloneView(
              target.id,
              membership.pullRequest,
              target.mergePolicy,
              target.stackPolicy,
            ),
          }
        if (input.action === "replan")
          return this.replanPullRequest(input, target, storedTarget, membership.pullRequest)
        return {
          status: "unavailable",
          standalone: true,
          reason: "The task's PR is standalone and has no stack controls to change.",
        }
      }
      initialWatch = this.watches.enroll({
        projectDirectory: this.repository.projectDirectory,
        taskID: input.taskID,
        targetID: target.id,
        pullRequestNumber: target.pullRequest.number,
        remote: target.remote,
        repository: target.repository,
        stackNumber: membership.snapshot.stackNumber,
      })
      this.wake?.()
    }
    if (!initialWatch) throw new Error("The task's stack binding could not be recorded")
    let watch = initialWatch
    const claimID = crypto.randomUUID()
    let submitted = false
    try {
      if (input.action === "replan") {
        if (!membership) throw new Error("The PR membership is unavailable")
        if (membership.kind === "standalone")
          return this.replanPullRequest(input, target, storedTarget, membership.pullRequest)
        const member = membership.snapshot.members.find(
          (candidate) => candidate.number === pullRequestNumber,
        )
        if (!member) throw new Error("The task's bound PR is not in the observed GitHub stack")
        const branch = member.branch
        const head = member.head
        const base = member.base
        const baseRevision = member.baseHead
        if (
          input.reviewedHead !== storedTarget.observedHead ||
          branch !== target.branch ||
          head !== input.reviewedHead
        )
          throw new Error("The reviewed PR identity changed; inspect and rebind the task first")
        if (!base || base === target.baseBranch)
          throw new Error("The task's PR base is unchanged; no replan is required")
        await this.resolveLandedClaim(target.id, target.remote, target.repository)
        if (
          watch.selectedMembers?.length ||
          this.watches.readMergeClaim(this.repository.projectDirectory, target.id)
        )
          throw new Error("Hold or resolve the previous stack selection before replanning its base")
        if (!baseRevision)
          throw new Error(
            "GitHub did not provide the new PR base commit; re-inspect before replanning",
          )
        if (input.baseBranch !== base || input.baseRevision !== baseRevision)
          throw new Error(
            "The requested PR base changed since review; re-inspect and replan it again",
          )
        if (!this.replanTaskPR)
          throw new Error("The runtime has not registered the task PR replan service")
        await this.replanTaskPR({
          targetID: target.id,
          expectedHead: storedTarget.observedHead,
          baseBranch: base,
          baseRevision,
        })
        await this.reconcileTaskPR?.(target.id)
        return {
          status: "replanned",
          stack: this.view(
            target.id,
            watch,
            membership.snapshot,
            target.mergePolicy,
            target.stackPolicy,
          ),
        }
      }
      const inspect = async () => {
        if (!membership) throw new Error("The PR membership is unavailable")
        if (membership.kind === "standalone")
          return this.standaloneView(
            target.id,
            membership.pullRequest,
            target.mergePolicy,
            target.stackPolicy,
            watch,
          )
        this.assertBoundTarget(membership.snapshot, target, storedTarget.observedHead)
        if (watch.stackNumber !== membership.snapshot.stackNumber) {
          if (
            watch.selectedMembers?.length ||
            this.watches.readMergeClaim(this.repository.projectDirectory, target.id)
          )
            throw new Error(
              "The task's PR moved after stack state was selected; hold or reconcile the previous claim before rebinding it.",
            )
          watch = this.watches.enroll({
            projectDirectory: this.repository.projectDirectory,
            taskID: input.taskID,
            targetID: target.id,
            pullRequestNumber,
            remote: target.remote!,
            repository: target.repository!,
            stackNumber: membership.snapshot.stackNumber,
          })
          this.wake?.()
        }
        return this.view(
          target.id,
          watch,
          membership.snapshot,
          target.mergePolicy,
          target.stackPolicy,
        )
      }
      if (input.action === "inspect") return { status: "inspected", stack: await inspect() }
      if (input.action === "heal") {
        const current = await inspect()
        if (current.kind !== "stack")
          return { status: "unavailable", reason: "A standalone PR has no stack base to heal." }
        this.assertBoundTarget(current.snapshot, target, storedTarget.observedHead)
        const healed = await healStackSurvivor(
          {
            directory: this.directory,
            remote: target.remote,
            repository: target.repository,
            stackNumber: watch.stackNumber,
            survivorPullRequest: target.pullRequest.number,
            expectedHead: storedTarget!.observedHead,
          },
          this.command ?? stackHostCommand,
        )
        await this.reconcileTaskPR?.(target.id)
        return {
          status: "healed",
          taskID: input.taskID,
          targetID: target.id,
          snapshot: healed.snapshot,
        }
      }
      if (input.action === "select") {
        const stack = await inspect()
        if (stack.kind !== "stack")
          return { status: "unavailable", reason: "Select requires an observed GitHub stack." }
        this.assertBoundTarget(stack.snapshot, target, storedTarget.observedHead)
        const selected = selectedStackMembers(stack.snapshot, input.selection)
        const members = stack.snapshot.members
          .filter((member) => selected.includes(member.number))
          .map((member, index, selectedMembers) => ({
            number: member.number,
            branch: member.branch,
            head: member.head,
            base: member.base,
            ...(member.baseHead ? { baseHead: member.baseHead } : {}),
            predecessor: selectedMembers[index - 1]?.number ?? null,
          }))
        const next = this.watches.select(
          this.repository.projectDirectory,
          target.id,
          {
            mode: input.selection.kind === "whole" ? "top" : "through",
            through: input.selection.kind === "whole" ? null : input.selection.through,
            members,
          },
          stack.snapshot.trunk,
        )
        return {
          status: "selected",
          stack: this.view(target.id, next, stack.snapshot, target.mergePolicy, target.stackPolicy),
        }
      }
      const current = await inspect()
      if (current.kind !== "stack")
        return {
          status: "unavailable",
          standalone: true,
          reason: "A standalone PR cannot merge through stack controls.",
        }
      this.assertBoundTarget(current.snapshot, target, storedTarget.observedHead)
      const selection = selectionForWatch(watch)
      if (!selection)
        return { status: "unavailable", reason: "Select a stack prefix before merging." }
      const approved = watch.selectedMembers
      if (!approved?.length)
        return {
          status: "unavailable",
          reason: "The selected prefix has no approved member heads.",
        }
      if (!watch.selectedTrunk)
        return {
          status: "unavailable",
          reason:
            "The selected prefix predates destination tracking; select it again before merging.",
        }
      const selectedTrunk = watch.selectedTrunk
      const automaticActionID = actionLease ? input.actionID : undefined
      const submittedMembers = approved.filter(
        (selected) =>
          current.snapshot.members.find((member) => member.number === selected.number)?.state ===
          "OPEN",
      )
      if (!submittedMembers.some((member) => member.number === pullRequestNumber))
        return {
          status: "unavailable",
          reason: "The automatic merge target is not an open member of the selected prefix.",
        }
      if (this.reconcileTaskPR) {
        const reconciliationIssue = await this.reconcileSelectedMergeMembers(
          target.repository,
          current.snapshot.members,
          approved,
          signal,
          actionLease,
        )
        if (reconciliationIssue) return { status: "unavailable", reason: reconciliationIssue }
      }
      if (this.reviewGate) {
        const review = await this.reviewGate({
          taskID: input.taskID,
          repository: target.repository,
          remote: target.remote,
          mergePolicy: target.mergePolicy,
          actionID: input.actionID,
          members: current.snapshot.members.filter((member) =>
            approved.some((selected) => selected.number === member.number),
          ),
        })
        actionLease?.assertCurrent()
        if (!review.allowed) return { status: "unavailable", reason: review.reason }
      }
      const merged = await mergeStack(
        {
          directory: this.directory,
          remote: target.remote,
          repository: target.repository,
          stackNumber: watch.stackNumber,
          targetPullRequest: approved.at(-1)!.number,
          expectedTrunk: watch.selectedTrunk ?? undefined,
          signal,
          beforeSubmit: () => {
            actionLease?.assertCurrent()
            this.repository.atomic((db) => {
              this.watches.claimMerge(
                this.repository.projectDirectory,
                target.id,
                {
                  mode: watch.mode,
                  through: watch.selectedThrough,
                  trunk: selectedTrunk,
                  members: approved,
                  ...(automaticActionID && { autoMergeActionID: automaticActionID }),
                },
                claimID,
              )
              if (automaticActionID)
                recordAutoMergeStackAttemptsIn(
                  db,
                  this.repository.projectDirectory,
                  target.repository!,
                  automaticActionID,
                  submittedMembers,
                  Date.now(),
                )
              this.watches.beginMergeSubmission(
                this.repository.projectDirectory,
                target.id,
                claimID,
              )
              // If acquiring the claim outlasted the review lease, roll it back before any CLI call.
              actionLease?.assertCurrent()
            })
            submitted = true
          },
          mergeMethod: input.mergeMethod,
          expectedMembers: approved,
        },
        this.command,
      )
      if (automaticActionID)
        this.repository.atomic((db) =>
          markAutoMergeStackSubmittedIn(
            db,
            this.repository.projectDirectory,
            target.repository!,
            automaticActionID,
            submittedMembers,
          ),
        )
      this.watches.finishMerge(
        this.repository.projectDirectory,
        target.id,
        claimID,
        "submitted",
        null,
      )
      submitted = false
      actionLease?.assertCurrent()
      const merge: StackMergeResult = {
        targetID: target.id,
        selection,
        status: "started",
        submittedMembers: submittedMembers.map(({ number, head }) => ({ number, head })),
        ...(merged ? { snapshot: merged } : {}),
      }
      await this.reconcileSubmittedMerge(target.id, signal, actionLease)
      return { status: "merge-requested", merge }
    } catch (error) {
      let reason = error instanceof Error ? error.message : String(error)
      if (submitted)
        this.watches.finishMerge(
          this.repository.projectDirectory,
          target.id,
          claimID,
          "pending",
          reason,
        )
      if (submitted && !signal?.aborted)
        try {
          actionLease?.assertCurrent()
          await this.reconcileTaskPR?.(target.id, signal)
          actionLease?.assertCurrent()
        } catch (reconciliationError) {
          reason = `${reason}; task PR reconciliation failed: ${reconciliationError instanceof Error ? reconciliationError.message : String(reconciliationError)}`
        }
      return {
        status: "unavailable",
        reason,
      }
    }
  }

  private targetIDForPullRequest(repository: string, number: number): string | undefined {
    return this.repository.read(
      (db) =>
        db
          .query<{ targetID: string }, [string, string, number]>(
            `SELECT target_id AS targetID
           FROM code_review_integration_targets
           WHERE project_directory=? AND repository=?
             AND json_extract(pull_request_json,'$.number')=?
           ORDER BY updated_at DESC,target_id LIMIT 1`,
          )
          .get(this.repository.projectDirectory, repository, number)?.targetID,
    )
  }

  private async reconcileSelectedMergeMembers(
    repository: string,
    currentMembers: StackSnapshot["members"],
    approved: NonNullable<StackWatchRow["selectedMembers"]>,
    signal?: AbortSignal,
    actionLease?: PrReviewActionLease,
  ): Promise<string | undefined> {
    for (const member of currentMembers) {
      if (!approved.some((selected) => selected.number === member.number)) continue
      if (member.state === "MERGED") continue
      const memberTargetID = this.targetIDForPullRequest(repository, member.number)
      if (!memberTargetID)
        return `PR #${member.number} has no enrolled task target to reconcile before merge.`
      const row = await this.reconcileTaskPR!(memberTargetID, signal)
      actionLease?.assertCurrent()
      if (
        row.state !== "stacked" ||
        row.currentHead !== member.head ||
        row.currentBaseBranch !== member.base ||
        (member.baseHead !== undefined && row.currentBaseRevision !== member.baseHead)
      )
        return `PR #${member.number} changed during pre-merge reconciliation. Re-inspect the stack.`
    }
  }

  private async reconcileSubmittedMerge(
    targetID: string,
    signal?: AbortSignal,
    actionLease?: PrReviewActionLease,
  ): Promise<void> {
    try {
      await this.reconcileTaskPR?.(targetID, signal)
      actionLease?.assertCurrent()
    } catch {
      // The submitted merge remains recorded for the stack watcher to reconcile.
    }
  }

  private view(
    targetID: string,
    watch: StackWatchRow,
    snapshot: StackSnapshot,
    mergePolicy: "manual" | "auto" | null | undefined,
    stackPolicy: "independent" | "together" | null | undefined,
  ): StackInspection {
    return {
      kind: "stack",
      targetID,
      snapshot,
      selectedTrunk: watch.selectedTrunk,
      selected: selectionForWatch(watch),
      selectedUpper: watch.selectedMembers?.at(-1)?.number ?? null,
      mergePolicy,
      stackPolicy,
      claim: watch
        ? this.watches.readMergeClaim(this.repository.projectDirectory, targetID)
        : undefined,
    }
  }

  private async observeMembership(
    remote: string,
    repository: string,
    pullRequest: number,
    signal?: AbortSignal,
  ): Promise<CurrentMembership> {
    const stack = await observeStack(
      { directory: this.directory, remote, repository, pullRequest },
      this.command ?? signal,
      this.command ? signal : undefined,
    )
    if (stack.status === "observed") return { kind: "stack", snapshot: stack.snapshot }
    if (stack.reason !== "No GitHub stack contains this pull request") throw new Error(stack.reason)
    return {
      kind: "standalone",
      pullRequest: await observePullRequest(
        { directory: this.directory, remote, repository, pullRequest },
        this.command ?? signal,
        this.command ? signal : undefined,
      ),
    }
  }

  private standaloneView(
    targetID: string,
    pullRequest: Awaited<ReturnType<typeof observePullRequest>>,
    mergePolicy: "manual" | "auto" | null | undefined,
    stackPolicy: "independent" | "together" | null | undefined,
    watch?: StackWatchRow,
  ): StackInspection {
    return {
      kind: "standalone",
      targetID,
      pullRequest,
      selectedTrunk: watch?.selectedTrunk ?? null,
      selected: watch ? selectionForWatch(watch) : null,
      selectedUpper: watch?.selectedMembers?.at(-1)?.number ?? null,
      mergePolicy,
      stackPolicy,
      claim: watch
        ? this.watches.readMergeClaim(this.repository.projectDirectory, targetID)
        : undefined,
    }
  }

  private async replanPullRequest(
    input: Extract<StackControlInput, { action: "replan" }>,
    target: NonNullable<ReturnType<CodeReviewIntegrationTargetStore["targetForTask"]>>["target"],
    storedTarget: NonNullable<ReturnType<CodeReviewIntegrationTargetStore["targetForTask"]>>,
    pullRequest: Awaited<ReturnType<typeof observePullRequest>>,
  ): Promise<StackControlResult> {
    if (!this.replanTaskPR)
      return {
        status: "unavailable",
        reason: "The runtime has not registered the task PR replan service",
      }
    if (
      input.reviewedHead !== storedTarget.observedHead ||
      pullRequest.branch !== target.branch ||
      pullRequest.head !== input.reviewedHead
    )
      return {
        status: "unavailable",
        reason: "The reviewed PR identity changed; inspect and rebind the task first",
      }
    if (pullRequest.base === target.baseBranch)
      return {
        status: "unavailable",
        reason: "The task's PR base is unchanged; no replan is required",
      }
    if (!pullRequest.baseHead)
      return {
        status: "unavailable",
        reason: "GitHub did not provide the new PR base commit; re-inspect before replanning",
      }
    if (input.baseBranch !== pullRequest.base || input.baseRevision !== pullRequest.baseHead)
      return {
        status: "unavailable",
        reason: "The requested PR base changed since review; re-inspect and replan it again",
      }
    await this.replanTaskPR({
      targetID: target.id,
      expectedHead: input.reviewedHead,
      baseBranch: input.baseBranch,
      baseRevision: input.baseRevision,
    })
    await this.reconcileTaskPR?.(target.id)
    return {
      status: "replanned",
      stack: this.standaloneView(target.id, pullRequest, target.mergePolicy, target.stackPolicy),
    }
  }

  private async resolveLandedClaim(
    targetID: string,
    remote: string,
    repository: string,
  ): Promise<void> {
    const claim = this.watches.readMergeClaim(this.repository.projectDirectory, targetID)
    if (!claim || (claim.state !== "pending" && claim.state !== "submitted")) return
    try {
      const observations = await Promise.all(
        claim.members.map((member) =>
          observePullRequest(
            {
              directory: this.directory,
              remote,
              repository,
              pullRequest: member.number,
            },
            this.command,
          ),
        ),
      )
      this.watches.resolveSubmittedMerge(this.repository.projectDirectory, targetID, observations)
    } catch {
      return
    }
  }

  private assertBoundTarget(
    snapshot: StackSnapshot,
    target: NonNullable<ReturnType<CodeReviewIntegrationTargetStore["targetForTask"]>>["target"],
    observedHead: string,
  ): void {
    const member = snapshot.members.find(
      (candidate) => candidate.number === target.pullRequest?.number,
    )
    if (!member) throw new Error("The task's bound PR is no longer in its enrolled stack")
    if (member.branch !== target.branch)
      throw new Error("The task's bound PR branch no longer matches its enrolled target")
    if (member.head !== observedHead)
      throw new Error(
        "The task's reviewed PR head changed; reconcile the target before changing stack state",
      )
  }

  private assertBoundPullRequest(
    pullRequest: Awaited<ReturnType<typeof observePullRequest>>,
    target: NonNullable<ReturnType<CodeReviewIntegrationTargetStore["targetForTask"]>>["target"],
    observedHead: string,
  ): void {
    if (pullRequest.number !== target.pullRequest?.number)
      throw new Error("The observed GitHub pull request does not match the enrolled target")
    if (pullRequest.branch !== target.branch || pullRequest.head !== observedHead)
      throw new Error("The task's reviewed PR identity changed; inspect and rebind the task")
  }
}

function selectionForWatch(
  watch: Pick<StackWatchRow, "mode" | "selectedThrough" | "selectedMembers">,
): StackSelection | null {
  if (!watch.selectedMembers) return null
  return watch.mode === "through" && watch.selectedThrough !== null
    ? { kind: "prefix", through: watch.selectedThrough }
    : watch.mode === "top"
      ? { kind: "whole" }
      : null
}

/** Registers the Architect-only stack control surface. */
export function registerStackControls(
  ctx: Pick<Plugin.Context, "tool" | "permission" | "location">,
  controls: StackControls,
) {
  return ctx.tool.transform((editor) => {
    editor.add({
      name: "lz-stack",
      description:
        "Inspect the task's enrolled GitHub PR stack, choose a whole stack or an inclusive prefix, and request an explicitly authorized merge. The runtime re-reads the remote stack and rejects stale snapshots. Use comment-triage-history to review this repository’s scored comment batches and recommend a confidence cutoff.",
      input: StackControlInput,
      output: z.record(z.string(), z.unknown()),
      options: { codemode: true, permission: "lz-stack" },
      execute: (input, call) =>
        typeof call.agent !== "string" ||
        !["architect", "lazers-architect"].includes(currentAgentID(call.agent))
          ? Effect.fail(new Tool.Error({ message: "Only the Architect can control a PR stack" }))
          : ctx.permission
              .assert({
                sessionID: call.sessionID,
                agent: call.agent,
                action: "lz-stack",
                resources: [ctx.location.directory],
              })
              .pipe(
                Effect.flatMap(() =>
                  Effect.tryPromise({
                    try: async () => {
                      const output = await controls.call(input, { sessionID: call.sessionID })
                      return { content: JSON.stringify(output), output: output as never }
                    },
                    catch: (error) => new Tool.Error({ message: String(error) }),
                  }),
                ),
              ),
    })
  })
}

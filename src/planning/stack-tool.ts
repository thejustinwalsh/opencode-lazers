import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import { z } from "zod"
import type { Plugin } from "@opencode/plugin/effect"
import { currentAgentID } from "../agents/names.ts"
import { CodeReviewIntegrationTargetStore } from "../code-review/integrations/target-store.ts"
import type { TaskRepository } from "../storage.ts"
import {
  mergeStack,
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
  z.strictObject({ action: z.literal("inspect"), taskID: z.uuid() }),
  z.strictObject({ action: z.literal("select"), taskID: z.uuid(), selection: targetSelection }),
  z.strictObject({
    action: z.literal("hold"),
    taskID: z.uuid(),
    reason: z.string().trim().min(1).max(500),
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
  }),
  z.strictObject({
    action: z.literal("heal"),
    taskID: z.uuid(),
    authorized: z.literal(true).describe("Explicit Architect authorization for this base update."),
  }),
])
export type StackControlInput = z.infer<typeof StackControlInput>
export type StackSelection = z.infer<typeof targetSelection>

export type StackInspection = {
  targetID: string
  snapshot: StackSnapshot
  selectedUpper: number | null
  selected: StackSelection | null
  mergePolicy: "manual" | "auto" | null | undefined
  stackPolicy: "independent" | "together" | null | undefined
  claim: StackMergeClaim | undefined
}

export type StackMergeResult = {
  targetID: string
  selection: StackSelection
  status: "started" | "queued" | "merged"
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
  | { status: "inspected"; stack: StackInspection }
  | { status: "selected"; stack: StackInspection }
  | { status: "held"; taskID: string; reason: string }
  | { status: "merge-requested"; merge: StackMergeResult }
  | { status: "healed"; taskID: string; targetID: string; snapshot: StackSnapshot }
  | { status: "unavailable"; reason: string }

type Caller = { sessionID: string }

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
  ) {
    this.targets = new CodeReviewIntegrationTargetStore(repository)
    this.watches = new StackWatchStore(repository)
  }

  async call(input: StackControlInput, _caller: Caller): Promise<StackControlResult> {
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
    const pullRequestNumber = target.pullRequest.number
    let watch = this.watches.readForTarget(this.repository.projectDirectory, target.id)
    if (!watch) {
      const adopted = await observeStack(
        {
          directory: this.directory,
          remote: target.remote,
          repository: target.repository,
          pullRequest: target.pullRequest.number,
        },
        this.command,
      )
      if (adopted.status !== "observed")
        return {
          status: "unavailable",
          reason: adopted.reason,
        }
      watch = this.watches.enroll({
        projectDirectory: this.repository.projectDirectory,
        taskID: input.taskID,
        targetID: target.id,
        pullRequestNumber: target.pullRequest.number,
        remote: target.remote,
        repository: target.repository,
        stackNumber: adopted.snapshot.stackNumber,
      })
      this.wake?.()
    }
    const claimID = crypto.randomUUID()
    let submitted = false
    try {
      if (input.action === "hold") {
        this.watches.clearSelection(
          this.repository.projectDirectory,
          target.id,
          input.confirmedMergeFailed,
        )
        return { status: "held", taskID: input.taskID, reason: input.reason }
      }
      const inspect = async () => {
        const observation = await observeStack(
          {
            directory: this.directory,
            remote: target.remote!,
            repository: target.repository!,
            stackNumber: watch.stackNumber,
          },
          this.command,
        )
        if (
          observation.status === "observed" &&
          observation.snapshot.members.some((member) => member.number === pullRequestNumber)
        )
          return this.view(
            target.id,
            watch,
            observation.snapshot,
            target.mergePolicy,
            target.stackPolicy,
          )
        if (observation.status === "unavailable" && !observation.reason.includes("(404)"))
          throw new Error(observation.reason)
        if (input.action !== "inspect")
          throw new Error(
            "The task's bound PR moved. Inspect this task again before changing its stack.",
          )
        const actual = await observeStack(
          {
            directory: this.directory,
            remote: target.remote!,
            repository: target.repository!,
            pullRequest: pullRequestNumber,
          },
          this.command,
        )
        if (actual.status !== "observed") throw new Error(actual.reason)
        this.assertBoundTarget(actual.snapshot, target, storedTarget.observedHead)
        const rebound = this.watches.enroll({
          projectDirectory: this.repository.projectDirectory,
          taskID: input.taskID,
          targetID: target.id,
          pullRequestNumber,
          remote: target.remote!,
          repository: target.repository!,
          stackNumber: actual.snapshot.stackNumber,
        })
        this.wake?.()
        return this.view(
          target.id,
          rebound,
          actual.snapshot,
          target.mergePolicy,
          target.stackPolicy,
        )
      }
      if (input.action === "inspect") return { status: "inspected", stack: await inspect() }
      if (input.action === "heal") {
        const current = await inspect()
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
        return {
          status: "healed",
          taskID: input.taskID,
          targetID: target.id,
          snapshot: healed.snapshot,
        }
      }
      if (input.action === "select") {
        const stack = await inspect()
        this.assertBoundTarget(stack.snapshot, target, storedTarget.observedHead)
        const selected = selectedStackMembers(stack.snapshot, input.selection)
        const members = stack.snapshot.members
          .filter((member) => selected.includes(member.number))
          .map((member) => ({ number: member.number, branch: member.branch, head: member.head }))
        const next = this.watches.select(this.repository.projectDirectory, target.id, {
          mode: input.selection.kind === "whole" ? "top" : "through",
          through: input.selection.kind === "whole" ? null : input.selection.through,
          members,
        })
        return {
          status: "selected",
          stack: this.view(target.id, next, stack.snapshot, target.mergePolicy, target.stackPolicy),
        }
      }
      const current = await inspect()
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
      const merged = await mergeStack(
        {
          directory: this.directory,
          remote: target.remote,
          repository: target.repository,
          stackNumber: watch.stackNumber,
          targetPullRequest: approved.at(-1)!.number,
          beforeSubmit: () => {
            this.watches.claimMerge(
              this.repository.projectDirectory,
              target.id,
              {
                mode: watch.mode,
                through: watch.selectedThrough,
                members: approved,
              },
              claimID,
            )
            submitted = true
          },
          mergeMethod: input.mergeMethod,
          expectedMembers: approved,
        },
        this.command,
      )
      this.watches.finishMerge(
        this.repository.projectDirectory,
        target.id,
        claimID,
        "submitted",
        null,
      )
      return {
        status: "merge-requested",
        merge: {
          targetID: target.id,
          selection,
          status: "started",
          ...(merged ? { snapshot: merged } : {}),
        },
      }
    } catch (error) {
      if (submitted)
        this.watches.finishMerge(
          this.repository.projectDirectory,
          target.id,
          claimID,
          "pending",
          error instanceof Error ? error.message : String(error),
        )
      return {
        status: "unavailable",
        reason: error instanceof Error ? error.message : String(error),
      }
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
      targetID,
      snapshot,
      selected: selectionForWatch(watch),
      selectedUpper: watch.selectedMembers?.at(-1)?.number ?? null,
      mergePolicy,
      stackPolicy,
      claim: this.watches.readMergeClaim(this.repository.projectDirectory, targetID),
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
        "Inspect the task's enrolled GitHub PR stack, choose a whole stack or an inclusive prefix, and request an explicitly authorized merge. The runtime re-reads the remote stack and rejects stale snapshots.",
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

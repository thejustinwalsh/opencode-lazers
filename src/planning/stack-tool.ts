import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import { z } from "zod"
import type { Plugin } from "@opencode/plugin/effect"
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
import { StackWatchStore, type StackWatchRow } from "../runner/stack-watch/store.ts"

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
  z.strictObject({ action: z.literal("hold"), taskID: z.uuid(), reason: z.string().trim().min(1).max(500) }),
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
  selected: StackSelection | null
}

export type StackMergeResult = {
  targetID: string
  selection: StackSelection
  status: "started" | "queued" | "merged"
  snapshot?: StackSnapshot
}

/** Resolve the exact inclusive set a prefix merge is allowed to request. */
export function selectedStackMembers(snapshot: StackSnapshot, selection: StackSelection): number[] {
  if (selection.kind === "whole") return snapshot.members.map((member) => member.number)
  const index = snapshot.members.findIndex((member) => member.number === selection.through)
  if (index < 0) throw new Error(`Pull request #${selection.through} is not in the observed stack`)
  const members = snapshot.members.slice(0, index + 1)
  if (members.some((member) => member.state !== "OPEN"))
    throw new Error("The requested merge prefix contains a non-open pull request")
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
  ) {
    this.targets = new CodeReviewIntegrationTargetStore(repository)
    this.watches = new StackWatchStore(repository)
  }

  async call(input: StackControlInput, caller: Caller): Promise<StackControlResult> {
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
          reason: adopted.reason.includes("zero or multiple")
            ? "The task's PR is standalone and has no GitHub stack to control."
            : adopted.reason,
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
    }
    try {
      if (input.action === "hold") {
        this.watches.clearSelection(this.repository.projectDirectory, target.id)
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
        if (observation.status !== "observed") throw new Error(observation.reason)
        return this.view(target.id, watch, observation.snapshot)
      }
      const stack = await inspect()
      if (input.action === "inspect") return { status: "inspected", stack }
      if (input.action === "heal") {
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
        return { status: "healed", taskID: input.taskID, targetID: target.id, snapshot: healed.snapshot }
      }
      if (input.action === "select") {
        const selected = selectedStackMembers(stack.snapshot, input.selection)
        const members = stack.snapshot.members
          .filter((member) => selected.includes(member.number))
          .map((member) => ({ number: member.number, branch: member.branch, head: member.head }))
        const next = this.watches.select(this.repository.projectDirectory, target.id, {
          mode: input.selection.kind === "whole" ? "top" : "through",
          through: input.selection.kind === "whole" ? null : input.selection.through,
          members,
        })
        return { status: "selected", stack: this.view(target.id, next, stack.snapshot) }
      }
      const selection = selectionForWatch(watch)
      if (!selection)
        return { status: "unavailable", reason: "Select a stack prefix before merging." }
      const approved = watch.selectedMembers
      if (!approved?.length)
        return {
          status: "unavailable",
          reason: "The selected prefix has no approved member heads.",
        }
      const current = await inspect()
      const currentPrefix = current.snapshot.members.slice(0, approved.length)
      if (
        currentPrefix.length !== approved.length ||
        currentPrefix.some(
          (member, index) =>
            member.number !== approved[index]!.number ||
            member.branch !== approved[index]!.branch ||
            member.head !== approved[index]!.head,
        )
      )
        return {
          status: "unavailable",
          reason: "The selected stack changed; inspect and select it again.",
        }
      const claim = this.watches.claimMerge(
        this.repository.projectDirectory,
        target.id,
        {
          mode: selection.kind === "whole" ? "top" : "through",
          through: selection.kind === "whole" ? null : selection.through,
          members: approved,
        },
        caller.sessionID,
      )
      if (claim === "busy")
        return { status: "unavailable", reason: "A merge request for this stack is already in progress." }
      if (claim === "pending")
        return {
          status: "unavailable",
          reason: "A previous merge request has an unresolved remote outcome. Inspect GitHub before retrying.",
        }
      const merged = await mergeStack(
        {
          directory: this.directory,
          remote: target.remote,
          repository: target.repository,
          stackNumber: watch.stackNumber,
          targetPullRequest: selection.kind === "prefix" ? selection.through : undefined,
          mergeMethod: input.mergeMethod,
          expectedMembers: approved,
        },
        this.command,
      )
      this.watches.finishMerge(
        this.repository.projectDirectory,
        target.id,
        caller.sessionID,
        "submitted",
        merged ?? null,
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
      if (input.action === "merge")
        this.watches.finishMerge(
          this.repository.projectDirectory,
          target.id,
          caller.sessionID,
          "pending",
          null,
          error instanceof Error ? error.message : String(error),
        )
      return {
        status: "unavailable",
        reason: error instanceof Error ? error.message : String(error),
      }
    }
  }

  private view(targetID: string, watch: StackWatchRow, snapshot: StackSnapshot): StackInspection {
    return { targetID, snapshot, selected: selectionForWatch(watch) }
  }
}

function selectionForWatch(
  watch: Pick<StackWatchRow, "mode" | "selectedThrough">,
): StackSelection | null {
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
        ctx.permission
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

import { Tool } from "@opencode/schema/tool"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { z } from "zod"
import type { TaskRepository } from "../../storage.ts"
import type { RunnerStore } from "../../runner/store.ts"
import { authorizeCodeReview } from "../comparisons/rpc.ts"
import { CodeReviewResolver } from "../comparisons/resolver.ts"
import { CodeReviewIntegrationStore } from "../integrations/store.ts"
import { reviewIntegrationNavigation } from "./integration-navigation.ts"
import { redactReviewText, safeReviewError } from "./privacy.ts"
import { makeCodeReviewReference } from "./links.ts"
import { CodeReviewDiscussionStore } from "./store.ts"
import { assertSameGoalCorrection } from "./correction-link.ts"
import { reviewTaskContext } from "./task-context.ts"
import { ReviewFindingsSelectionSchema } from "../findings/contract.ts"
import { reviewFindingsReader } from "../findings/read.ts"

type ReadReviewContext = Pick<Plugin.Context, "tool" | "permission" | "session" | "rpc">

const inputSchema = z.union([
  z.strictObject({ threadID: z.string().uuid() }),
  ReviewFindingsSelectionSchema,
])

const toolError = (error: unknown) => new Tool.Error({ message: safeReviewError(error).message })

function correctionNavigation(
  repository: TaskRepository,
  threadTaskID: string,
  correctionTaskID: string | null,
) {
  if (!correctionTaskID) return null
  try {
    repository.read((db) =>
      assertSameGoalCorrection(db, repository.projectDirectory, threadTaskID, correctionTaskID),
    )
  } catch {
    return { status: "unavailable" as const, taskID: correctionTaskID }
  }
  const task = repository.get(correctionTaskID)
  if (!task) return { status: "unavailable" as const, taskID: correctionTaskID }
  return {
    status: "available" as const,
    taskID: correctionTaskID,
    taskReference: repository.referenceFor(correctionTaskID) ?? correctionTaskID,
    objective: redactReviewText(task.proposal.objective),
  }
}

/** Register the Architect-only, read-only pinned discussion tool. */
export function registerReadReviewTool(
  ctx: ReadReviewContext,
  repository: TaskRepository,
  runner: RunnerStore,
  projectID: string,
) {
  const discussions = new CodeReviewDiscussionStore(repository)
  const integrations = new CodeReviewIntegrationStore(repository)
  const resolver = new CodeReviewResolver(repository, runner, projectID)
  const findings = reviewFindingsReader(resolver)
  return ctx.tool.transform((editor) => {
    editor.add({
      name: "lz-read-review",
      description:
        "Read a pinned Review discussion by threadID, or the same advisory findings as Changes by comparisonID with optional provider, limit and cursor. Architect-only and read-only.",
      input: inputSchema,
      output: z.unknown(),
      options: { codemode: true, pinned: true, permission: "lz-read-review" },
      execute: (input, context) =>
        ctx.permission
          .assert({
            sessionID: context.sessionID,
            agent: context.agent,
            action: "lz-read-review",
            resources: ["*"],
          })
          .pipe(
            Effect.flatMap(() =>
              Effect.tryPromise({
                try: async (signal) => {
                  if (String(context.agent) !== "architect")
                    throw new Tool.Error({
                      message: "Review discussions are restricted to Architect",
                    })
                  const request = inputSchema.parse(input)
                  await authorizeCodeReview(
                    ctx,
                    context.sessionID,
                    projectID,
                    repository.projectDirectory,
                    signal,
                  )
                  if ("comparisonID" in request) {
                    const output = await findings.read(request, signal)
                    return { content: JSON.stringify(output), output }
                  }
                  const thread = discussions.thread(request.threadID)
                  if (!thread) throw new Error("Review thread is unavailable")
                  const task = reviewTaskContext(repository, thread.taskID)
                  const page = discussions.comments(thread.id, 50)
                  const reference = makeCodeReviewReference({
                    threadID: thread.id,
                    source: thread.anchor.source,
                    range: thread.anchor.range,
                    taskReference: task.reference,
                  })
                  const correction = correctionNavigation(
                    repository,
                    thread.taskID,
                    thread.correctionTaskID,
                  )
                  const navigationTasks = [
                    {
                      taskID: thread.taskID,
                      taskReference: task.reference,
                    },
                    ...(correction?.status === "available"
                      ? [
                          {
                            taskID: correction.taskID,
                            taskReference: correction.taskReference,
                          },
                        ]
                      : []),
                  ]
                  const integrated = await Promise.all(
                    navigationTasks.map((entry) =>
                      reviewIntegrationNavigation({
                        integrations,
                        resolver,
                        thread,
                        ...entry,
                        signal,
                      }),
                    ),
                  )
                  const output = {
                    thread,
                    comments: page.comments,
                    commentsNextCursor: page.nextCursor,
                    task,
                    reference,
                    navigation: {
                      correction,
                      integrations: integrated,
                    },
                  }
                  return { content: JSON.stringify(output), output }
                },
                catch: toolError,
              }),
            ),
          ),
    })
  })
}

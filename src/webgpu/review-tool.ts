import type { Plugin } from "@opencode/plugin/effect"
import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import { TaskReviewInput } from "./task-review.ts"
import { TaskReviewer } from "./task-review.ts"
import type { ConfiguredDecisions } from "../planning/decision/configured.ts"

export function registerTaskReviewTool(
  ctx: {
    tool: Pick<Plugin.Context["tool"], "transform">
    permission: Pick<Plugin.Context["permission"], "assert">
    location: Plugin.Context["location"]
  },
  reviewer: TaskReviewer,
  enabled: () => boolean = () => true,
) {
  return ctx.tool.transform((editor) => {
    if (!enabled()) return
    editor.add({
      name: "lz-verify-task",
      description:
        "Review a task draft against the original request and evidence. Returns structural issues, advisory findings and the next step. Use the returned reviewID for revisions. The Architect decides whether the draft meets the request; runtime checks the implementation after dispatch.",
      input: TaskReviewInput,
      options: { codemode: true, permission: "lz-verify-task" },
      execute: (input, context) =>
        Effect.suspend(() =>
          enabled()
            ? ctx.permission
                .assert({
                  sessionID: context.sessionID,
                  agent: context.agent,
                  action: "lz-verify-task",
                  resources: ["*"],
                })
                .pipe(
                  Effect.flatMap(() =>
                    Effect.tryPromise({
                      try: (signal) =>
                        reviewer.verify(
                          input,
                          JSON.stringify([
                            ctx.location.project.canonical,
                            context.sessionID,
                            context.agent,
                          ]),
                          signal,
                        ),
                      catch: (error) => new Tool.Error({ message: String(error) }),
                    }),
                  ),
                  Effect.map((result) => ({
                    content: JSON.stringify(result),
                  })),
                )
            : Effect.fail(
                new Tool.Error({
                  message:
                    "Automated task review is unavailable.\n\nNext action: Continue from the task and evidence, or configure a System One model in Settings to use advisory review.",
                }),
              ),
        ),
    })
  })
}

export function registerConfiguredTaskReview(ctx: Plugin.Context, decisions: ConfiguredDecisions) {
  const reviewer = new TaskReviewer(
    {
      get: (key) => Effect.runPromise(ctx.storage.get(key)),
      set: (key, value) =>
        Effect.runPromise(ctx.storage.set(key, JSON.parse(JSON.stringify(value)))),
    },
    () => {
      const model = decisions.select()
      return { ...decisions.transport(model), model }
    },
  )
  return Effect.gen(function* () {
    yield* registerTaskReviewTool(ctx, reviewer)
    yield* ctx.agent.transform((editor) => {
      if (!editor.get("architect")) return
      editor.update("architect", (agent) => {
        agent.permissions.push({ action: "lz-verify-task", resource: "*", effect: "allow" })
      })
    })
  })
}

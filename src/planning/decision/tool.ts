import type { Plugin } from "@opencode/plugin/effect"
import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import { DecisionToolInput, SystemOneSuccess } from "../../webgpu/system-one.ts"
import type { ConfiguredDecisions } from "./configured.ts"

export function registerDecisionTool(
  ctx: Pick<Plugin.Context, "tool" | "permission">,
  decisions: ConfiguredDecisions,
) {
  return ctx.tool.transform((editor) => {
    editor.add({
      name: "lz-decide",
      description:
        "Classify, check, or score supplied facts with the configured OpenCode decision model. Send one short shared state and batch independent questions: noul for a yes probability, choice for distinct named options, score for an ordered rubric with concrete levels. Returns typed answers, probabilities and usage. Use exact tools for facts they can compute. Investigate ambiguous or consequential answers.",
      input: DecisionToolInput,
      output: SystemOneSuccess,
      options: { codemode: true, permission: "lz-decide" },
      execute: (input, call) =>
        ctx.permission
          .assert({
            sessionID: call.sessionID,
            agent: call.agent,
            action: "lz-decide",
            resources: ["*"],
          })
          .pipe(
            Effect.flatMap(() =>
              Effect.tryPromise({
                try: async (signal) => {
                  const model = decisions.select()
                  const result = await decisions.transport(model).systemOne(input, { signal })
                  if ("error" in result) throw new Error(result.error)
                  return result
                },
                catch: (cause) =>
                  new Tool.Error({
                    message: `${cause instanceof Error ? cause.message : String(cause)} Continue with the supplied facts or select an available decision model in Settings.`,
                  }),
              }),
            ),
            Effect.map((output) => ({ output, content: JSON.stringify(output) })),
          ),
    })
  })
}

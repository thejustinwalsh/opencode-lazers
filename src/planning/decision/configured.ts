import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { globalSettings } from "../../projects/settings.ts"
import type { TaskRepository } from "../../storage.ts"
import { describe, SystemOneRequest } from "../../webgpu/system-one.ts"
import type { SystemOneInput, SystemOneOutput } from "../../webgpu/system-one.ts"
import { decodeExternalAnswers, externalQuestions } from "./external-decisions.ts"
import type { ExternalGenerate } from "./external-decisions.ts"

export function configuredDecisions(
  ctx: Pick<Plugin.Context, "experimental" | "model">,
  repository: Pick<TaskRepository, "read">,
) {
  const generate: ExternalGenerate = async (input, signal) => {
    const send = () =>
      Effect.runPromise(ctx.experimental.generate.decisions(input as never), { signal })
    try {
      return (await send()) as never
    } catch (error) {
      const missing = (value: unknown) =>
        value && typeof value === "object" && "_tag" in value && value._tag === "ModelNotFoundError"
      if (!missing(error) && !missing(error instanceof Error ? error.cause : null)) throw error
      const catalog = await Effect.runPromise(ctx.model.list({ types: ["decision"] }), { signal })
      if (
        !catalog.data.some(
          (model) =>
            model.id === input.model.id &&
            model.providerID === input.model.providerID &&
            model.enabled,
        )
      )
        throw error
      return (await send()) as never
    }
  }

  return {
    generate,
    select() {
      const selected = globalSettings(repository).decisionModel
      return selected.kind === "external"
        ? { providerID: selected.providerID, id: selected.modelID }
        : undefined
    },
    transport(model: { providerID: string; id: string } | undefined) {
      return {
        async systemOne(
          input: SystemOneInput,
          options?: { signal?: AbortSignal },
        ): Promise<SystemOneOutput | { error: string }> {
          if (!model) return { error: "Choose a decision model in Settings → LAZERS → Projects." }
          const request = SystemOneRequest.parse(input)
          const timeout = AbortSignal.timeout(request.timeoutMs)
          const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout
          const result = await generate(
            {
              model,
              input: [{ type: "text", text: describe(request.state) }],
              questions: externalQuestions(request.questions),
            },
            signal,
          )
          return {
            model: `${model.providerID}/${model.id}`,
            answers: decodeExternalAnswers(result, request.questions),
            usage: {
              input_tokens: result.tokens?.input ?? null,
              output_tokens: result.tokens?.output ?? null,
            },
          }
        },
      }
    },
  }
}
export type ConfiguredDecisions = ReturnType<typeof configuredDecisions>

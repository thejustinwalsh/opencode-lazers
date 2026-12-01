import type { Decider } from "./procedure.ts"
import {
  decodeExternalAnswers,
  externalQuestions,
  isExternalModelRefusal,
} from "./external-decisions.ts"
import type { ExternalGenerate } from "./external-decisions.ts"

export { MalformedExternalDecisionResponse } from "./external-decisions.ts"
export type { ExternalGenerate } from "./external-decisions.ts"

/**
 * A catalogue model through the host. A model the host refuses as a decision model makes the
 * decider unavailable for the rest of the process.
 */
export function externalDecider(
  generate: ExternalGenerate,
  model: { providerID: string; modelID: string; variant?: string },
): Decider {
  let refused = false
  return {
    id: "external",
    model: `${model.providerID}/${model.modelID}${model.variant ? ` [variant=${model.variant}]` : ""}`,
    available: () => (refused ? { ok: false, reason: "no-model" } : { ok: true }),
    async ask(state, questions, signal) {
      let result: Awaited<ReturnType<ExternalGenerate>>
      try {
        result = await generate(
          {
            model: {
              providerID: model.providerID,
              id: model.modelID,
              ...(model.variant ? { variant: model.variant } : {}),
            },
            input: [{ type: "text", text: state }],
            questions: externalQuestions(questions),
          },
          signal,
        )
      } catch (error) {
        if (isExternalModelRefusal(error)) refused = true
        throw error
      }
      return {
        answers: decodeExternalAnswers(result, questions),
        inputTokens: result.tokens?.input ?? 0,
      }
    },
  }
}

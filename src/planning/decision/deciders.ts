import type { SystemOneInput } from "../../webgpu/system-one.ts"
import type { Answers, Decider } from "./procedure.ts"
import {
  decodeExternalAnswers,
  externalQuestions,
  isExternalModelRefusal,
} from "./external-decisions.ts"
import type { ExternalGenerate } from "./external-decisions.ts"

export { MalformedExternalDecisionResponse } from "./external-decisions.ts"
export type { ExternalGenerate } from "./external-decisions.ts"

/** The longest the local model may take on one small request; the procedure's budget is wider. */
const LOCAL_REQUEST_TIMEOUT_MS = 10_000

type SystemOneReply =
  | { error: string }
  | {
      answers: Record<string, { type: string } & Record<string, unknown>>
      usage: { input_tokens: number }
    }

/**
 * The local model, through the `systemOne` RPC. It declines at once when no Desktop window is
 * attached or the "decisions" feature is off, instead of waiting for the broker's deadline.
 */
export function localDecider(
  broker: { attached(): boolean },
  featureOn: () => boolean,
  systemOne: (input: SystemOneInput, signal: AbortSignal) => Promise<SystemOneReply>,
  model = "d1-omni-2b",
): Decider {
  return {
    id: "local",
    model,
    available: () =>
      !featureOn()
        ? { ok: false, reason: "feature-off" }
        : !broker.attached()
          ? { ok: false, reason: "no-window" }
          : { ok: true },
    async ask(state, questions, signal) {
      const reply = await systemOne(
        { model: "d1-omni-2b", state, questions, timeoutMs: LOCAL_REQUEST_TIMEOUT_MS },
        signal,
      )
      if ("error" in reply) throw new Error(reply.error)
      const answers: Answers = {}
      for (const [name, answer] of Object.entries(reply.answers)) {
        if (answer.type === "noul") answers[name] = { type: "noul", noul: answer.noul as number }
        else if (answer.type === "choice")
          answers[name] = {
            type: "choice",
            choice: answer.choice as string,
            probabilities: answer.probabilities as Record<string, number>,
            confidence: answer.confidence as number,
          }
        else if (answer.type === "score")
          answers[name] = {
            type: "score",
            probabilities: answer.probabilities as Record<string, number>,
          }
      }
      return { answers, inputTokens: reply.usage.input_tokens }
    },
  }
}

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

export type DecisionModelSetting =
  | { kind: "local" }
  | { kind: "external"; providerID: string; modelID: string }
  | { kind: "architect" }

/** `undefined` when no decision model is configured; the step then records `unavailable: no-model`. */
export function deciderFor(
  setting: DecisionModelSetting,
  parts: { local?: Decider; generate?: ExternalGenerate },
): Decider | undefined {
  if (setting.kind === "local") return parts.local
  if (setting.kind === "external" && parts.generate)
    return externalDecider(parts.generate, {
      providerID: setting.providerID,
      modelID: setting.modelID,
    })
  return undefined
}

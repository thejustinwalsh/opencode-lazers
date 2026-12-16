import type { SystemOneInput } from "../../planning/decision/system-one.ts"
import type { Answers, Decider } from "../../planning/decision/procedure.ts"

/** The longest the local model may take on one small request; the procedure's budget is wider. */
const LOCAL_REQUEST_TIMEOUT_MS = 10_000

type SystemOneReply =
  | { error: string }
  | {
      answers: Record<string, { type: string } & Record<string, unknown>>
      usage: { input_tokens: number }
    }

/**
 * Replay an injected D1 reference response for historical study comparisons.
 */
export function recordedD1Decider(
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

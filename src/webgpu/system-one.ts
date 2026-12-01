import { z } from "zod"

/** Serialized System One RPC envelope bound; this is not the model's token context capacity. */
export const SYSTEM_ONE_TRANSPORT_MAX_CHARS = 64_000

const content = z.union([z.string(), z.record(z.string(), z.json()), z.array(z.json())])
const question = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("noul"),
    instructions: content,
    criteria: z.object({ true: content, false: content }).nullish(),
  }),
  z.strictObject({
    type: z.literal("choice"),
    instructions: content,
    criteria: z
      .record(z.string().min(1).max(64), content.nullable())
      .refine(
        (value) => Object.keys(value).length >= 2 && Object.keys(value).length <= 20,
        "Use 2–20 choices",
      ),
  }),
  z.strictObject({
    type: z.literal("score"),
    instructions: content,
    criteria: z.array(content).min(2).max(10),
  }),
])
const decisionFields = {
  state: content.describe("Relevant facts or a short excerpt shared by all questions."),
  questions: z
    .record(z.string().min(1).max(100), question)
    .refine(
      (value) => Object.keys(value).length >= 1 && Object.keys(value).length <= 16,
      "Use 1–16 questions",
    )
    .describe("Independent questions keyed by the observation each one should return."),
}

const withinEnvelope = (value: unknown) =>
  JSON.stringify(value).length <= SYSTEM_ONE_TRANSPORT_MAX_CHARS
const envelopeError = `System One serialized transport envelope exceeds ${SYSTEM_ONE_TRANSPORT_MAX_CHARS} characters`

export const DecisionToolInput = z
  .strictObject(decisionFields)
  .refine(withinEnvelope, envelopeError)
export const SystemOneRequest = z
  .strictObject({
    ...decisionFields,
    model: z.string().optional(),
    timeoutMs: z.int().min(1_000).max(120_000).default(60_000),
  })
  .refine(withinEnvelope, envelopeError)
export type SystemOneInput = z.input<typeof SystemOneRequest>
export type SystemOneQuestion = z.infer<typeof question>
const probability = z.number().min(0).max(1)
export const SystemOneAnswer = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("noul"), noul: probability }),
  z.strictObject({
    type: z.literal("choice"),
    choice: z.string(),
    probabilities: z.record(z.string(), probability),
    confidence: probability,
  }),
  z.strictObject({
    type: z.literal("score"),
    score: z.number(),
    probabilities: z.record(z.string(), probability),
    legend: z.record(z.string(), z.string()),
    confidence: probability,
  }),
])
export const SystemOneSuccess = z.strictObject({
  model: z.string(),
  answers: z.record(z.string(), SystemOneAnswer),
  usage: z.strictObject({
    input_tokens: z.int().min(0).nullable(),
    output_tokens: z.int().min(0).nullable(),
  }),
})
export const SystemOneResult = z.union([SystemOneSuccess, z.strictObject({ error: z.string() })])
export type SystemOneOutput = z.infer<typeof SystemOneSuccess>

export type AnswersFor<Q extends Record<string, SystemOneQuestion>> = {
  [K in keyof Q]: Q[K] extends { type: "noul" }
    ? { type: "noul"; noul: number }
    : Q[K] extends { type: "choice"; criteria: infer C }
      ? {
          type: "choice"
          choice: Extract<keyof C, string>
          probabilities: Record<Extract<keyof C, string>, number>
          confidence: number
        }
      : {
          type: "score"
          score: number
          probabilities: Record<string, number>
          legend: Record<string, string>
          confidence: number
        }
}

/** SDK-style type inference over OpenCode RPC. Errors throw, never become a decision. */
export function systemOneClient(transport: {
  systemOne(
    input: SystemOneInput,
    options?: { signal?: AbortSignal },
  ): Promise<z.infer<typeof SystemOneResult>>
}) {
  return {
    async systemOne<const Q extends Record<string, SystemOneQuestion>>(
      input: Omit<SystemOneInput, "questions"> & { questions: Q },
      options?: { signal?: AbortSignal },
    ): Promise<Omit<SystemOneOutput, "answers"> & { answers: AnswersFor<Q> }> {
      const request = SystemOneRequest.parse(input)
      const result = await transport.systemOne(request, options)
      if ("error" in result) throw new Error(result.error)
      const output = validateSystemOne(request, result)
      return output as Omit<SystemOneOutput, "answers"> & { answers: AnswersFor<Q> }
    },
  }
}

/** Validate semantic correspondence as well as shape before any caller can use a decision. */
export function validateSystemOne(input: SystemOneInput, result: unknown): SystemOneOutput {
  const request = SystemOneRequest.parse(input)
  const output = SystemOneSuccess.parse(result)
  if (Object.keys(output.answers).length !== Object.keys(request.questions).length)
    throw new Error("Decision answer names do not match the request")
  for (const [name, q] of Object.entries(request.questions)) {
    const answer = output.answers[name]
    if (!Object.hasOwn(output.answers, name) || !answer || answer.type !== q.type)
      throw new Error("Decision answer type does not match the question")
    if (
      answer.type === "choice" &&
      q.type === "choice" &&
      !Object.hasOwn(q.criteria, answer.choice)
    )
      throw new Error("Decision chose an undeclared option")
    if (answer.type !== "noul") {
      const keys =
        q.type === "choice"
          ? Object.keys(q.criteria)
          : q.type === "score"
            ? q.criteria.map((_, i) => String(i))
            : []
      if (
        Object.keys(answer.probabilities).length !== keys.length ||
        keys.some((key) => !Object.hasOwn(answer.probabilities, key)) ||
        Math.abs(Object.values(answer.probabilities).reduce((a, b) => a + b, 0) - 1) > 0.00001
      )
        throw new Error("Decision distribution does not match the question")
      const distribution = Object.values(answer.probabilities)
      const maximum = Math.max(...distribution)
      if (Math.abs(answer.confidence - maximum) > 0.00001)
        throw new Error("Decision confidence does not match its distribution")
      if (
        answer.type === "choice" &&
        Math.abs(answer.probabilities[answer.choice]! - maximum) > 0.00001
      )
        throw new Error("Decision choice does not match its distribution")
      if (answer.type === "score" && q.type === "score") {
        const expected = keys.reduce((sum, key, i) => sum + answer.probabilities[key]! * i, 0)
        if (
          Math.abs(answer.score - expected) > 0.00001 ||
          Object.keys(answer.legend).length !== keys.length ||
          keys.some((key, i) => answer.legend[key] !== describe(q.criteria[i]))
        )
          throw new Error("Decision score or legend does not match its rubric")
      }
    }
  }
  return output
}

export const describe = (value: unknown): string =>
  typeof value === "string" ? value : JSON.stringify(value, null, 2)

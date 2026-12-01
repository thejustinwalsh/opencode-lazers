import { describe } from "../../webgpu/system-one.ts"
import type { SystemOneAnswer, SystemOneQuestion } from "../../webgpu/system-one.ts"
import type { z } from "zod"
type TypedAnswers = Record<string, z.infer<typeof SystemOneAnswer>>

type ExternalQuestion =
  | {
      type: "predicate"
      name: string
      instructions: string
      criteria?: { true?: string; false?: string }
    }
  | {
      type: "choice"
      name: string
      instructions: string
      choices: { value: string; description?: string }[]
    }
  | { type: "score"; name: string; instructions: string; levels: { label: string }[] }

type ExternalAnswer =
  | { type: "predicate"; name: string; probability: number }
  | {
      type: "choice"
      name: string
      choice: string | boolean
      probabilities: { value: string | boolean; probability: number }[]
      confidence: number
    }
  | {
      type: "score"
      name: string
      score: number
      probabilities: { value: number; label: string; probability: number }[]
      confidence: number
    }
  | { type: "error"; name: string; reason: string; message?: string }

export type ExternalGenerate = (
  input: {
    model: { providerID: string; id: string; variant?: string }
    input: { type: "text"; text: string }[]
    questions: ExternalQuestion[]
  },
  signal: AbortSignal,
) => Promise<{ answers: ExternalAnswer[]; tokens?: { input?: number; output?: number } }>

export class MalformedExternalDecisionResponse extends Error {
  constructor(reason: string) {
    super(`Malformed decision response: ${reason}`)
    this.name = "MalformedExternalDecisionResponse"
  }
}

const isProbability = (value: number) => Number.isFinite(value) && value >= 0 && value <= 1

export function isExternalModelRefusal(error: unknown) {
  const tag = error && typeof error === "object" ? (error as { _tag?: unknown })._tag : undefined
  return tag === "UnsupportedModelError" || tag === "ModelNotFoundError"
}

function invalidDistribution(name: string): never {
  throw new MalformedExternalDecisionResponse(`invalid probability distribution for ${name}`)
}

function probabilityEntry(candidate: unknown): [string, number] | undefined {
  if (!candidate || typeof candidate !== "object") return undefined
  const item = candidate as Record<string, unknown>
  if (
    !(
      typeof item.value === "string" ||
      typeof item.value === "boolean" ||
      typeof item.value === "number"
    ) ||
    typeof item.probability !== "number" ||
    !isProbability(item.probability)
  )
    return undefined
  return [String(item.value), item.probability]
}

function probabilityMap(name: string, value: unknown) {
  if (!Array.isArray(value)) return invalidDistribution(name)
  const mapped = new Map<string, number>()
  for (const candidate of value as unknown[]) {
    const entry = probabilityEntry(candidate)
    if (!entry || mapped.has(entry[0])) return invalidDistribution(name)
    mapped.set(...entry)
  }
  return mapped
}

function checkedProbabilities(name: string, value: unknown, expected: readonly string[]) {
  const mapped = probabilityMap(name, value)
  if (
    mapped.size !== expected.length ||
    expected.some((key) => !mapped.has(key)) ||
    Math.abs([...mapped.values()].reduce((sum, item) => sum + item, 0) - 1) > 0.00001
  )
    throw new MalformedExternalDecisionResponse(`probability distribution does not match ${name}`)
  return Object.fromEntries(mapped)
}

function externalQuestion(name: string, question: SystemOneQuestion): ExternalQuestion {
  const instructions =
    typeof question.instructions === "string"
      ? question.instructions
      : JSON.stringify(question.instructions)
  if (question.type === "noul")
    return {
      type: "predicate",
      name,
      instructions,
      ...(question.criteria
        ? {
            criteria: {
              true: String(question.criteria.true),
              false: String(question.criteria.false),
            },
          }
        : {}),
    }
  if (question.type === "choice")
    return {
      type: "choice",
      name,
      instructions,
      choices: Object.entries(question.criteria).map(([value, description]) => ({
        value,
        ...(description ? { description: String(description) } : {}),
      })),
    }
  return {
    type: "score",
    name,
    instructions,
    levels: question.criteria.map((level) => ({ label: String(level) })),
  }
}

export function externalQuestions(questions: Record<string, SystemOneQuestion>) {
  return Object.entries(questions).map(([name, question]) => externalQuestion(name, question))
}

function malformedAnswer(name: string): never {
  throw new MalformedExternalDecisionResponse(`answer type does not match ${name}`)
}

function predicateAnswer(name: string, answer: ExternalAnswer): TypedAnswers[string] {
  if (answer.type !== "predicate") return malformedAnswer(name)
  if (!isProbability(answer.probability))
    throw new MalformedExternalDecisionResponse(`invalid predicate probability for ${name}`)
  return { type: "noul", noul: answer.probability }
}

function choiceAnswer(
  name: string,
  question: Extract<SystemOneQuestion, { type: "choice" }>,
  answer: ExternalAnswer,
): TypedAnswers[string] {
  if (answer.type !== "choice") return malformedAnswer(name)
  const choices = Object.keys(question.criteria)
  if (!choices.includes(String(answer.choice)) || !isProbability(answer.confidence))
    throw new MalformedExternalDecisionResponse(`invalid choice answer for ${name}`)
  return {
    type: "choice",
    choice: String(answer.choice),
    probabilities: checkedProbabilities(name, answer.probabilities, choices),
    confidence: answer.confidence,
  }
}

function scoreAnswer(
  name: string,
  question: Extract<SystemOneQuestion, { type: "score" }>,
  answer: ExternalAnswer,
): TypedAnswers[string] {
  if (answer.type !== "score") return malformedAnswer(name)
  const levels = question.criteria.map((_, index) => String(index))
  if (
    !Number.isFinite(answer.score) ||
    answer.score < 0 ||
    answer.score > levels.length - 1 ||
    !isProbability(answer.confidence)
  )
    throw new MalformedExternalDecisionResponse(`invalid score answer for ${name}`)
  return {
    type: "score",
    score: answer.score,
    confidence: answer.confidence,
    legend: Object.fromEntries(
      question.criteria.map((label, index) => [String(index), describe(label)]),
    ),
    probabilities: checkedProbabilities(name, answer.probabilities, levels),
  }
}

function decodedAnswer(
  name: string,
  question: SystemOneQuestion,
  answer: ExternalAnswer,
): TypedAnswers[string] {
  if (answer.type === "error") throw new Error(`${answer.reason}: ${answer.message ?? ""}`)
  if (question.type === "noul") return predicateAnswer(name, answer)
  if (question.type === "choice") return choiceAnswer(name, question, answer)
  return scoreAnswer(name, question, answer)
}

function answerName(candidate: unknown) {
  if (
    !candidate ||
    typeof candidate !== "object" ||
    typeof (candidate as { name?: unknown }).name !== "string"
  )
    throw new MalformedExternalDecisionResponse("an answer has no string name")
  return (candidate as { name: string }).name
}

function assertExpectedAnswerNames(
  names: ReadonlyMap<string, ExternalAnswer>,
  questions: Record<string, SystemOneQuestion>,
) {
  const expectedNames = Object.keys(questions)
  if (
    names.size !== expectedNames.length ||
    expectedNames.some((name) => !names.has(name)) ||
    [...names.keys()].some((name) => !Object.hasOwn(questions, name))
  )
    throw new MalformedExternalDecisionResponse("answer names do not match the request")
}

function namedAnswers(value: unknown, questions: Record<string, SystemOneQuestion>) {
  if (
    !value ||
    typeof value !== "object" ||
    !Array.isArray((value as { answers?: unknown }).answers)
  )
    throw new MalformedExternalDecisionResponse("answers are not an array")
  const byName = new Map<string, ExternalAnswer>()
  for (const candidate of (value as { answers: unknown[] }).answers) {
    const name = answerName(candidate)
    if (byName.has(name)) throw new MalformedExternalDecisionResponse(`duplicate answer ${name}`)
    byName.set(name, candidate as ExternalAnswer)
  }
  assertExpectedAnswerNames(byName, questions)
  return byName
}

export function decodeExternalAnswers(
  result: unknown,
  questions: Record<string, SystemOneQuestion>,
): TypedAnswers {
  const byName = namedAnswers(result, questions)
  const answers: TypedAnswers = {}
  for (const [name, question] of Object.entries(questions))
    answers[name] = decodedAnswer(name, question, byName.get(name)!)
  return answers
}

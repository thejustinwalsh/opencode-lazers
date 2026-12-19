import { recordedD1Decider } from "./reference-d1.ts"
import {
  externalDecider,
  MalformedExternalDecisionResponse,
  type ExternalGenerate,
} from "../../planning/decision/deciders.ts"
import type { Answers, Decider } from "../../planning/decision/procedure.ts"
import type { SystemOneInput } from "../../planning/decision/system-one.ts"
import {
  SYSTEM_ONE_CORPUS,
  SYSTEM_ONE_CORPUS_ID,
  SYSTEM_ONE_CORPUS_REVISION,
  SYSTEM_ONE_CORPUS_SHA256,
  questionForStudyCase,
  assertFrozenStudyCorpus,
} from "./corpus.ts"
import type {
  SystemOneStudyAnswer,
  SystemOneStudyAttempt,
  SystemOneStudyCase,
  SystemOneStudyResult,
  SystemOneStudyRoute,
} from "./contract.ts"
import { routeKey } from "./routes.ts"

type LocalSystemOne = Parameters<typeof recordedD1Decider>[2]

type UsageCapture = {
  inputTokens: number | null
  outputTokens: number | null
}

type StudyExecutor = {
  route: SystemOneStudyRoute
  decider: Decider
  usage: UsageCapture
  resetUsage(): void
}

class StudyAnswerValidationError extends Error {
  constructor(reason: string) {
    super(`Malformed study answer: ${reason}`)
    this.name = "StudyAnswerValidationError"
  }
}

function tokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
}

function captureUsage(input: unknown, output: unknown): UsageCapture {
  return { inputTokens: tokenCount(input), outputTokens: tokenCount(output) }
}

function validateDistribution(
  probabilities: Record<string, number>,
  expected: readonly string[],
  name: string,
) {
  const actual = Object.keys(probabilities)
  if (
    actual.length !== expected.length ||
    expected.some((label) => !Object.hasOwn(probabilities, label)) ||
    actual.some((label) => !expected.includes(label)) ||
    actual.some((label) => {
      const value = probabilities[label]
      return value === undefined || !Number.isFinite(value) || value < 0 || value > 1
    }) ||
    Math.abs(Object.values(probabilities).reduce((sum, value) => sum + value, 0) - 1) > 0.00001
  )
    throw new StudyAnswerValidationError(`probability distribution does not match ${name}`)
  return { ...probabilities }
}

function binaryAnswer(answer: Answers[string]): SystemOneStudyAnswer {
  if (answer.type !== "noul")
    throw new StudyAnswerValidationError("answer type does not match the binary question")
  if (!Number.isFinite(answer.noul) || answer.noul < 0 || answer.noul > 1)
    throw new StudyAnswerValidationError("invalid binary probability")
  return {
    label: answer.noul >= 0.7 ? "yes" : answer.noul <= 0.3 ? "no" : "uncertain",
    probabilities: { yes: answer.noul, no: 1 - answer.noul },
    confidence: null,
  }
}

function choiceAnswer(
  question: Extract<SystemOneStudyCase["question"], { type: "choice" }>,
  answer: Answers[string],
): SystemOneStudyAnswer {
  if (answer.type !== "choice")
    throw new StudyAnswerValidationError("answer type does not match the choice question")
  const choices = Object.keys(question.criteria)
  if (!choices.includes(answer.choice))
    throw new StudyAnswerValidationError("choice is not in the frozen question")
  if (!Number.isFinite(answer.confidence) || answer.confidence < 0 || answer.confidence > 1)
    throw new StudyAnswerValidationError("invalid native choice confidence")
  return {
    label: answer.choice,
    probabilities: validateDistribution(answer.probabilities, choices, "choice"),
    confidence: answer.confidence,
  }
}

function scoreAnswer(
  question: Extract<SystemOneStudyCase["question"], { type: "score" }>,
  answer: Answers[string],
): SystemOneStudyAnswer {
  if (answer.type !== "score")
    throw new StudyAnswerValidationError("answer type does not match the score question")
  const labels = question.criteria.map((_, index) => String(index))
  const probabilities = validateDistribution(answer.probabilities, labels, "score")
  const selected = labels.reduce((best, label) =>
    probabilities[label]! > probabilities[best]! ? label : best,
  )
  return { label: selected, probabilities, confidence: null }
}

function answerFor(testCase: SystemOneStudyCase, answers: Answers): SystemOneStudyAnswer {
  if (Object.keys(answers).length !== 1 || !Object.hasOwn(answers, "answer"))
    throw new StudyAnswerValidationError("answer names do not match the corpus question")
  const answer = answers.answer
  if (!answer) throw new StudyAnswerValidationError("the corpus answer is missing")
  if (testCase.question.type === "noul") return binaryAnswer(answer)
  if (testCase.question.type === "choice") return choiceAnswer(testCase.question, answer)
  return scoreAnswer(testCase.question, answer)
}

function errorDetails(error: unknown) {
  const value = error && typeof error === "object" ? (error as Record<string, unknown>) : {}
  const rawMessage = error instanceof Error ? error.message : String(error)
  const message = rawMessage
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/(api[_-]?key|token|secret)=\S+/gi, "$1=[redacted]")
    .replace(/https?:\/\/[^\s)]+/gi, "[url]")
    .slice(0, 500)
  return {
    name: error instanceof Error ? error.name : "Error",
    code: typeof value._tag === "string" ? value._tag : null,
    message,
  }
}

function makeExecutor(
  route: SystemOneStudyRoute,
  input: {
    systemOne?: LocalSystemOne
    generate: ExternalGenerate
    localAttached: () => boolean
    localFeatureOn: () => boolean
  },
): StudyExecutor {
  const usage: UsageCapture = { inputTokens: null, outputTokens: null }
  const resetUsage = () => {
    usage.inputTokens = null
    usage.outputTokens = null
  }
  if (route.kind === "local-d1") {
    const trackedSystemOne: LocalSystemOne = async (request: SystemOneInput, signal) => {
      if (!input.systemOne) throw new Error("Historical D1 replay requires a reference transport")
      const response = await input.systemOne(request, signal)
      if ("error" in response) resetUsage()
      else {
        const tokens = response.usage as { input_tokens?: unknown }
        Object.assign(usage, captureUsage(tokens.input_tokens, 0))
      }
      return response
    }
    return {
      route,
      decider: recordedD1Decider(
        { attached: input.localAttached },
        input.localFeatureOn,
        trackedSystemOne,
      ),
      usage,
      resetUsage,
    }
  }

  const trackedGenerate: ExternalGenerate = async (request, signal) => {
    const response = await input.generate(request, signal)
    Object.assign(usage, captureUsage(response.tokens?.input, response.tokens?.output))
    return response
  }
  return {
    route,
    decider: externalDecider(trackedGenerate, {
      providerID: route.providerID,
      modelID: route.modelID,
      ...(route.variant ? { variant: route.variant } : {}),
    }),
    usage,
    resetUsage,
  }
}

function failureAttempt(
  testCase: SystemOneStudyCase,
  repetition: number,
  executor: StudyExecutor,
  elapsedMs: number | null,
  outcome: "unsupported" | "malformed" | "error",
  failure: { name: string; code: string | null; message: string },
): SystemOneStudyAttempt {
  return {
    caseID: testCase.id,
    repetition,
    route: executor.route,
    outcome,
    elapsedMs,
    usage: { ...executor.usage },
    failure,
  }
}

async function runAttempt(
  testCase: SystemOneStudyCase,
  repetition: number,
  executor: StudyExecutor,
  clock: () => number,
  signal: AbortSignal,
): Promise<SystemOneStudyAttempt> {
  executor.resetUsage()
  const available = executor.decider.available()
  if (!available.ok)
    return failureAttempt(testCase, repetition, executor, null, "unsupported", {
      name: "RouteUnavailable",
      code: available.reason,
      message: available.reason,
    })

  const started = clock()
  try {
    const reply = await executor.decider.ask(testCase.state, questionForStudyCase(testCase), signal)
    const answer = answerFor(testCase, reply.answers)
    return {
      caseID: testCase.id,
      repetition,
      route: executor.route,
      outcome: "answered",
      elapsedMs: Math.max(0, clock() - started),
      usage: { ...executor.usage },
      answer,
    }
  } catch (error) {
    if (signal.aborted) throw error
    const failure = errorDetails(error)
    const outcome =
      error instanceof MalformedExternalDecisionResponse ||
      error instanceof StudyAnswerValidationError
        ? "malformed"
        : failure.code === "UnsupportedModelError" || failure.code === "ModelNotFoundError"
          ? "unsupported"
          : "error"
    return failureAttempt(
      testCase,
      repetition,
      executor,
      Math.max(0, clock() - started),
      outcome,
      failure,
    )
  }
}

function assertUniqueRoutes(routes: readonly SystemOneStudyRoute[]) {
  const keys = new Set<string>()
  for (const route of routes) {
    const key = routeKey(route)
    if (keys.has(key)) throw new Error(`Study route is duplicated: ${key}`)
    keys.add(key)
  }
}

async function runAttempts(
  cases: readonly SystemOneStudyCase[],
  repetitions: number,
  executors: readonly StudyExecutor[],
  clock: () => number,
  signal: AbortSignal,
) {
  const attempts: SystemOneStudyAttempt[] = []
  for (const [caseIndex, testCase] of cases.entries())
    for (let repetition = 1; repetition <= repetitions; repetition++) {
      if (signal.aborted) throw new Error("System One study was aborted")
      for (let offset = 0; offset < executors.length; offset++) {
        const index = (caseIndex + repetition - 1 + offset) % executors.length
        attempts.push(await runAttempt(testCase, repetition, executors[index]!, clock, signal))
      }
    }
  return attempts
}

export async function runSystemOneStudy(input: {
  generate: ExternalGenerate
  systemOne?: LocalSystemOne
  routes: readonly SystemOneStudyRoute[]
  unsupportedGoRoutes?: SystemOneStudyResult["routeSelection"]["unsupported"]
  repetitions?: number
  clock?: () => number
  signal?: AbortSignal
  localAttached?: () => boolean
  localFeatureOn?: () => boolean
}): Promise<SystemOneStudyResult> {
  const repetitions = input.repetitions ?? 1
  if (!Number.isInteger(repetitions) || repetitions < 1)
    throw new Error("Study repetitions must be a positive integer")
  assertFrozenStudyCorpus()
  const cases = SYSTEM_ONE_CORPUS
  assertUniqueRoutes(input.routes)
  const clock = input.clock ?? (() => performance.now())
  const signal = input.signal ?? new AbortController().signal
  const startedAt = new Date().toISOString()
  const executors = input.routes.map((route) =>
    makeExecutor(route, {
      systemOne: input.systemOne,
      generate: input.generate,
      localAttached: input.localAttached ?? (() => true),
      localFeatureOn: input.localFeatureOn ?? (() => true),
    }),
  )
  const attempts = await runAttempts(cases, repetitions, executors, clock, signal)
  return {
    startedAt,
    corpus: {
      id: SYSTEM_ONE_CORPUS_ID,
      revision: SYSTEM_ONE_CORPUS_REVISION,
      sha256: SYSTEM_ONE_CORPUS_SHA256,
      cases: cases.length,
      protocol: "native-system-one-typed-question",
    },
    repetitions,
    routeSelection: {
      source: "OpenCode model.list({ types: ['decision'] })",
      goProviderID: "opencode-go",
      selectedRoutes: [...input.routes],
      unsupported: input.unsupportedGoRoutes ?? [],
    },
    attempts,
  }
}

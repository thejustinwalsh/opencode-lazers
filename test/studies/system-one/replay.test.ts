import { expect, test } from "bun:test"
import type { ExternalGenerate } from "../../../src/planning/decision/deciders.ts"
import type { SystemOneInput } from "../../../src/planning/decision/system-one.ts"
import { SYSTEM_ONE_CORPUS, questionForStudyCase } from "../../../src/studies/system-one/corpus.ts"
import { summarizeSystemOneStudy } from "../../../src/studies/system-one/report.ts"
import { LOCAL_D1_ROUTE, selectGoDecisionRoutes } from "../../../src/studies/system-one/routes.ts"
import { runSystemOneStudy } from "../../../src/studies/system-one/replay.ts"
import type {
  SystemOneStudyCase,
  SystemOneStudyRoute,
} from "../../../src/studies/system-one/contract.ts"

const byState = new Map(SYSTEM_ONE_CORPUS.map((testCase) => [testCase.state, testCase]))

function expectedFor(routeID: string, testCase: SystemOneStudyCase) {
  if (routeID === "local" && testCase.id === "binary-sqlite-preference") return "no"
  if (routeID === "wrong" && testCase.id === "binary-sqlite-preference") return "no"
  return testCase.oracle.expected
}

function localReply(testCase: SystemOneStudyCase, label: string) {
  const question = testCase.question
  if (question.type === "noul")
    return {
      model: "d1-omni-2b" as const,
      answers: { answer: { type: "noul" as const, noul: label === "yes" ? 0.9 : 0.1 } },
      usage: { input_tokens: 13, output_tokens: 0 as const },
    }
  if (question.type === "choice") {
    const probabilities = Object.fromEntries(
      Object.keys(question.criteria).map((choice) => [choice, choice === label ? 1 : 0]),
    )
    return {
      model: "d1-omni-2b" as const,
      answers: {
        answer: { type: "choice" as const, choice: label, probabilities, confidence: 1 },
      },
      usage: { input_tokens: 13, output_tokens: 0 as const },
    }
  }
  const index = Number(label)
  return {
    model: "d1-omni-2b" as const,
    answers: {
      answer: {
        type: "score" as const,
        score: index,
        probabilities: Object.fromEntries(
          question.criteria.map((_, level) => [String(level), level === index ? 1 : 0]),
        ),
        legend: Object.fromEntries(question.criteria.map((text, level) => [String(level), text])),
        confidence: 1,
      },
    },
    usage: { input_tokens: 13, output_tokens: 0 as const },
  }
}

function nativeAnswers(
  question: Parameters<ExternalGenerate>[0]["questions"][number],
  label: string,
) {
  if (question.type === "predicate")
    return [
      {
        type: "predicate" as const,
        name: question.name,
        probability: label === "yes" ? 0.9 : 0.1,
      },
    ]
  if (question.type === "choice")
    return [
      {
        type: "choice" as const,
        name: question.name,
        choice: label,
        probabilities: question.choices.map(({ value }) => ({
          value,
          probability: value === label ? 1 : 0,
        })),
        confidence: 1,
      },
    ]
  const index = Number(label)
  return [
    {
      type: "score" as const,
      name: question.name,
      score: index,
      probabilities: question.levels.map((level, value) => ({
        value,
        label: level.label,
        probability: value === index ? 1 : 0,
      })),
      confidence: 1,
    },
  ]
}

test("route selection uses only enabled native Go decision routes and preserves variants", () => {
  const selection = selectGoDecisionRoutes([
    {
      id: "jev-1.14",
      providerID: "opencode-go",
      type: "decision",
      enabled: true,
      variants: [],
    },
    {
      id: "reasoner",
      providerID: "opencode-go",
      type: "decision",
      enabled: true,
      variants: [{ id: "low" }, { id: "high" }],
    },
    {
      id: "jev-1.14",
      providerID: "openrouter",
      type: "decision",
      enabled: true,
      variants: [],
    },
    {
      id: "disabled",
      providerID: "opencode-go",
      type: "decision",
      enabled: false,
      variants: [],
    },
    {
      id: "chat-only",
      providerID: "opencode-go",
      type: "chat",
      enabled: true,
      variants: [],
    },
  ])
  expect(
    selection.routes.map(({ providerID, modelID, variant }) => [providerID, modelID, variant]),
  ).toEqual([
    ["opencode-go", "jev-1.14", undefined],
    ["opencode-go", "reasoner", "high"],
    ["opencode-go", "reasoner", "low"],
  ])
  expect(selection.unsupported).toEqual([
    {
      providerID: "opencode-go",
      modelID: "disabled",
      reason: "route is not enabled in the native catalog",
    },
    {
      providerID: "opencode-go",
      modelID: "chat-only",
      reason: "catalog type is chat, not decision",
    },
  ])
})

test("all routes receive the same frozen typed inputs and correctness stays separate from agreement", async () => {
  const routes: SystemOneStudyRoute[] = [
    LOCAL_D1_ROUTE,
    {
      kind: "opencode-go",
      providerID: "opencode-go",
      modelID: "accurate",
      catalogCost: [{ input: 0.042, output: 0, cache: { read: 0, write: 0 } }],
    },
    {
      kind: "opencode-go",
      providerID: "opencode-go",
      modelID: "wrong",
      variant: "high",
    },
  ]
  const received: { route: string; state: string; question: unknown }[] = []
  const localInputs: SystemOneInput[] = []
  const generate: ExternalGenerate = async (request) => {
    const state = request.input[0]!.text
    const testCase = byState.get(state)!
    const routeID = request.model.id
    received.push({
      route: `${request.model.providerID}/${routeID}${request.model.variant ? `#${request.model.variant}` : ""}`,
      state,
      question: request.questions,
    })
    return {
      answers: nativeAnswers(request.questions[0]!, expectedFor(routeID, testCase)),
      tokens: { input: 23, output: 0 },
    }
  }
  let localCalls = 0
  let time = 0
  const result = await runSystemOneStudy({
    generate,
    systemOne: async (input: SystemOneInput) => {
      localCalls++
      localInputs.push(input)
      const testCase = byState.get(String(input.state))!
      const label = expectedFor("local", testCase)
      return localReply(testCase, label) as never
    },
    routes,
    repetitions: 2,
    clock: () => ++time,
  })
  const expectedRequests = SYSTEM_ONE_CORPUS.length * 2
  expect(result.attempts).toHaveLength(expectedRequests * routes.length)
  expect(localCalls).toBe(expectedRequests)
  expect(localInputs).toHaveLength(expectedRequests)
  expect(
    localInputs.every((input) => {
      const testCase = byState.get(String(input.state))!
      return (
        JSON.stringify(input.questions) === JSON.stringify(questionForStudyCase(testCase)) &&
        Object.isFrozen(input.questions.answer)
      )
    }),
  ).toBe(true)
  expect(received).toHaveLength(expectedRequests * 2)
  expect(received.every((entry) => entry.state === byState.get(entry.state)?.state)).toBe(true)
  for (const testCase of SYSTEM_ONE_CORPUS) {
    const matching = received.filter((entry) => entry.state === testCase.state)
    expect(matching).toHaveLength(4)
    const canonicalQuestion = JSON.stringify(matching[0]?.question)
    expect(matching.every((entry) => JSON.stringify(entry.question) === canonicalQuestion)).toBe(
      true,
    )
    expect(matching[0]?.question).toMatchObject([
      {
        name: "answer",
        instructions: testCase.question.instructions,
      },
    ])
  }
  expect(received.every((entry) => !("oracle" in entry))).toBe(true)
  expect(received.filter((entry) => entry.route === "opencode-go/wrong#high")).toHaveLength(
    expectedRequests,
  )
  expect(result.attempts.every((attempt) => attempt.outcome === "answered")).toBe(true)
  expect(result.attempts.every((attempt) => attempt.elapsedMs === 1)).toBe(true)

  const summary = summarizeSystemOneStudy(result)
  const local = summary.routes.find((entry) => entry.route.kind === "local-d1")!
  const accurate = summary.routes.find(
    (entry) => entry.route.kind === "opencode-go" && entry.route.modelID === "accurate",
  )!
  const wrong = summary.routes.find(
    (entry) => entry.route.kind === "opencode-go" && entry.route.modelID === "wrong",
  )!
  expect(local.quality.correct.count).toBe(expectedRequests - 2)
  expect(accurate.quality.correct.count).toBe(expectedRequests)
  expect(accurate.agreementWithLocalD1.sameLabel).toBe(expectedRequests - 2)
  expect(wrong.quality.correct.count).toBe(expectedRequests - 2)
  expect(wrong.agreementWithLocalD1.sameLabel).toBe(expectedRequests)
  expect(accurate.quality.useful.count).toBe(expectedRequests)
  expect(accurate.usage.input).toEqual({
    measuredCalls: expectedRequests,
    missingCalls: 0,
    tokens: expectedRequests * 23,
  })
  expect(accurate.pricing.knownUncachedSubtotalUSD).toBeCloseTo(
    (expectedRequests * 23 * 0.042) / 1_000_000,
  )
  expect(accurate.pricing.exactMarketCostUSD).toBeNull()
  expect(wrong.route.variant).toBe("high")
})

test("a native refusal stays unsupported and never falls back or synthesizes answers", async () => {
  const refusal = Object.assign(new Error("native model route not found"), {
    _tag: "ModelNotFoundError",
  })
  let calls = 0
  const result = await runSystemOneStudy({
    generate: async () => {
      calls++
      throw refusal
    },
    systemOne: async (input: SystemOneInput) => {
      const testCase = byState.get(String(input.state))!
      return localReply(testCase, testCase.oracle.expected) as never
    },
    routes: [
      LOCAL_D1_ROUTE,
      { kind: "opencode-go", providerID: "opencode-go", modelID: "unavailable" },
    ],
  })
  const goAttempts = result.attempts.filter((attempt) => attempt.route.kind === "opencode-go")
  expect(calls).toBe(1)
  expect(goAttempts).toHaveLength(SYSTEM_ONE_CORPUS.length)
  expect(goAttempts.every((attempt) => attempt.outcome === "unsupported")).toBe(true)
  expect(goAttempts.every((attempt) => attempt.answer === undefined)).toBe(true)
  expect(goAttempts[0]?.failure).toMatchObject({ code: "ModelNotFoundError" })
  expect(goAttempts[1]?.failure).toMatchObject({ code: "no-model" })
  expect(goAttempts.filter((attempt) => attempt.elapsedMs !== null)).toHaveLength(1)
  expect(goAttempts[1]?.elapsedMs).toBeNull()
  const goSummary = summarizeSystemOneStudy(result).routes.find(
    (entry) => entry.route.kind === "opencode-go",
  )!
  expect(goSummary.requests).toMatchObject({ attempted: SYSTEM_ONE_CORPUS.length, issued: 1 })
  expect(goSummary.latencyMs.issuedRequests.samples).toBe(1)
  expect(goSummary.quality.correct.count).toBe(0)
})

test("malformed native responses are recorded, not coerced into negative labels", async () => {
  const result = await runSystemOneStudy({
    generate: async () => ({ answers: [] }),
    systemOne: async (input: SystemOneInput) => {
      const testCase = byState.get(String(input.state))!
      return localReply(testCase, testCase.oracle.expected) as never
    },
    routes: [
      LOCAL_D1_ROUTE,
      { kind: "opencode-go", providerID: "opencode-go", modelID: "malformed" },
    ],
  })
  const bad = result.attempts.filter((attempt) => attempt.route.kind === "opencode-go")
  expect(bad).toHaveLength(SYSTEM_ONE_CORPUS.length)
  expect(bad.every((attempt) => attempt.outcome === "malformed")).toBe(true)
  expect(bad.every((attempt) => attempt.answer === undefined)).toBe(true)
})

test("a disabled local feature remains unsupported without issuing System One calls", async () => {
  let calls = 0
  const result = await runSystemOneStudy({
    generate: async () => ({ answers: [] }),
    systemOne: async () => {
      calls++
      return { error: "should not run" } as never
    },
    routes: [LOCAL_D1_ROUTE],
    localFeatureOn: () => false,
  })
  expect(calls).toBe(0)
  expect(result.attempts).toHaveLength(SYSTEM_ONE_CORPUS.length)
  expect(result.attempts.every((attempt) => attempt.outcome === "unsupported")).toBe(true)
  expect(result.attempts.every((attempt) => attempt.answer === undefined)).toBe(true)
  expect(result.attempts.every((attempt) => attempt.elapsedMs === null)).toBe(true)
})

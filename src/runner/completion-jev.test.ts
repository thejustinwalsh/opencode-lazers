import { expect, test } from "bun:test"
import { configuredCompletionJev } from "./completion-jev.ts"
import { type SelfEvaluationPacket } from "./completion-packet.ts"

function packet(overrides: Partial<SelfEvaluationPacket> = {}): SelfEvaluationPacket {
  return {
    worked: "The requested behavior is present in the candidate.",
    wentWrong: "none; the passing checks show no failure.",
    struggled: "no obstacle; the change followed the established path.",
    recommendations: "No follow-up is needed because the checks passed.",
    ...overrides,
  }
}

function judgeFixture(answer: (key: string, request: number) => number) {
  const calls: Array<{ questions: Record<string, unknown>; state?: unknown }> = []
  const decisions = {
    select: () => ({ providerID: "test", id: "judge" }),
    transport: () => ({
      systemOne: async (input: { questions: Record<string, unknown>; state?: unknown }) => {
        calls.push(input)
        return {
          model: "test/judge",
          answers: Object.fromEntries(
            Object.keys(input.questions).map((key) => [
              key,
              { type: "noul" as const, noul: answer(key, calls.length) },
            ]),
          ),
          usage: { input_tokens: 1, output_tokens: 1 },
        }
      },
    }),
  } as unknown as Parameters<typeof configuredCompletionJev>[0]
  return { judge: configuredCompletionJev(decisions), calls }
}

test("a complete grounded packet passes after the broad and specific requests", async () => {
  const { judge, calls } = judgeFixture((key) => (key === "grounded" ? 0.8 : 1))
  const result = await judge({
    role: "implementation",
    packet: packet(),
    evidence: { checks: ["pass"] },
  })

  expect(result).toEqual({ accepted: true, score: 0.8 })
  expect(calls).toHaveLength(2)
  expect(Object.keys(calls[0]!.questions)).toEqual(["informative"])
  expect(Object.keys(calls[1]!.questions)).toEqual([
    "worked",
    "wentWrong",
    "struggled",
    "recommendations",
    "grounded",
  ])
})

test("an uninformative packet gets worked feedback without a second request or role score", async () => {
  const { judge, calls } = judgeFixture((key) => (key === "informative" ? 0.1 : 1))
  const result = await judge({
    role: "audit",
    packet: packet({ worked: "Looks good." }),
    evidence: { checks: ["pass"] },
  })

  expect(result).toEqual({
    accepted: false,
    feedback: "Describe the result you observed on this task.",
  })
  expect(result.score).toBeUndefined()
  expect(calls).toHaveLength(1)
})

test("an informative but incomplete packet gets its first ordered field and no role score", async () => {
  const { judge, calls } = judgeFixture((key, request) => {
    if (request === 1) return 1
    return key === "wentWrong" || key === "struggled" ? 0.1 : 1
  })
  const result = await judge({
    role: "verification",
    packet: packet({ wentWrong: "ok", struggled: "ok" }),
    previousScore: 0.2,
    evidence: { checks: ["pass"] },
  })

  expect(result).toEqual({
    accepted: false,
    feedback: "Tell us what went wrong or remains unresolved, or say that nothing did.",
  })
  expect(result.score).toBeUndefined()
  expect(calls).toHaveLength(2)
})

test("configured Jev keeps the no-model fallback", async () => {
  let calls = 0
  const decisions = {
    select: () => undefined,
    transport: () => ({
      systemOne: async () => {
        calls++
        throw new Error("should not infer without a configured model")
      },
    }),
  } as unknown as Parameters<typeof configuredCompletionJev>[0]
  const result = await configuredCompletionJev(decisions)({
    role: "audit",
    packet: packet(),
    evidence: {},
  })
  expect(result.accepted).toBe(true)
  expect(calls).toBe(0)
})

test("configured Jev sends complete evidence to the grounded question", async () => {
  const { judge, calls } = judgeFixture(() => 1)
  const evidence = {
    report: "full evidence ".repeat(2_000),
    checks: Array.from({ length: 20 }, (_, i) => i),
  }

  await judge({ role: "audit", packet: packet(), evidence })

  expect(calls).toHaveLength(2)
  expect((calls[1]!.state as { evidence: string }).evidence).toBe(JSON.stringify(evidence))
})

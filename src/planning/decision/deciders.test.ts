import { expect, test } from "bun:test"
import { agentChoiceQuestion } from "./tree.ts"
import { externalDecider, MalformedExternalDecisionResponse } from "./deciders.ts"

const signal = new AbortController().signal

test("the external mapping keeps a 5-way choice's keys and probabilities", async () => {
  let sent: unknown
  const decider = externalDecider(
    async (input) => {
      sent = input
      return {
        answers: [
          {
            type: "choice",
            name: "agents",
            choice: "critic",
            probabilities: ["comprehension", "grounding", "readiness", "critic", "zoom-out"].map(
              (value) => ({ value, probability: 0.2 }),
            ),
            confidence: 0.2,
          },
        ],
        tokens: { input: 80 },
      }
    },
    { providerID: "openrouter", modelID: "m" },
  )
  const reply = await decider.ask("state", { agents: agentChoiceQuestion() }, signal)
  const question = (sent as { questions: { choices: { value: string }[] }[] }).questions[0]!
  expect(question.choices.map((c) => c.value)).toHaveLength(5)
  const answer = reply.answers.agents as { probabilities: Record<string, number> }
  expect(Object.keys(answer.probabilities)).toHaveLength(5)
  expect(Object.values(answer.probabilities).reduce((a, b) => a + b, 0)).toBeCloseTo(1)
  expect(reply.inputTokens).toBe(80)
})

test("the external decider preserves the exact native provider, model and variant", async () => {
  let sent: unknown
  const decider = externalDecider(
    async (input) => {
      sent = input
      return {
        answers: [{ type: "predicate", name: "eligible", probability: 0.9 }],
      }
    },
    { providerID: "opencode-go", modelID: "decision-model", variant: "high" },
  )
  await decider.ask("state", { eligible: { type: "noul", instructions: "Does it apply?" } }, signal)
  expect(decider.model).toBe("opencode-go/decision-model [variant=high]")
  expect(sent).toMatchObject({
    model: { providerID: "opencode-go", id: "decision-model", variant: "high" },
  })
})

test("the external decider rejects missing, duplicate and invalid typed answers", async () => {
  const questions = { eligible: agentChoiceQuestion() }
  const malformed = [
    { answers: [] },
    {
      answers: [
        {
          type: "choice" as const,
          name: "eligible",
          choice: "critic",
          probabilities: [{ value: "critic", probability: 0.8 }],
          confidence: 0.8,
        },
        {
          type: "choice" as const,
          name: "eligible",
          choice: "critic",
          probabilities: [{ value: "critic", probability: 0.8 }],
          confidence: 0.8,
        },
      ],
    },
    {
      answers: [
        {
          type: "choice" as const,
          name: "eligible",
          choice: "not-an-agent",
          probabilities: [{ value: "not-an-agent", probability: 1 }],
          confidence: 1,
        },
      ],
    },
  ]
  for (const result of malformed) {
    const decider = externalDecider(async () => result as never, {
      providerID: "p",
      modelID: "m",
    })
    await expect(decider.ask("s", questions, signal)).rejects.toBeInstanceOf(
      MalformedExternalDecisionResponse,
    )
    expect(decider.available()).toEqual({ ok: true })
  }
})

test("a model the host refuses makes the external decider unavailable", async () => {
  const refusal = Object.assign(new Error("no"), { _tag: "UnsupportedModelError" })
  const decider = externalDecider(
    async () => {
      throw refusal
    },
    { providerID: "p", modelID: "m" },
  )
  expect(decider.available()).toEqual({ ok: true })
  await expect(decider.ask("s", {}, signal)).rejects.toThrow()
  expect(decider.available()).toEqual({ ok: false, reason: "no-model" })
})

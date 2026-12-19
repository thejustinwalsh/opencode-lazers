import { expect, test } from "bun:test"
import { validateSystemOne, systemOneClient } from "./system-one.ts"

test("typed and server callers reject plausible but mismatched decision payloads", async () => {
  const request = {
    model: "opencode-go/jev-1.14",
    state: { status: "open" },
    questions: {
      route: {
        type: "choice" as const,
        instructions: "Route?",
        criteria: { a: "Open", b: "Closed" },
      },
      score: { type: "score" as const, instructions: "Level?", criteria: ["Low", "High"] },
    },
  }
  const output = {
    model: "opencode-go/jev-1.14",
    answers: {
      route: {
        type: "choice" as const,
        choice: "a",
        confidence: 0.8,
        probabilities: { a: 0.8, b: 0.2 },
      },
      score: {
        type: "score" as const,
        score: 0.6,
        confidence: 0.6,
        probabilities: { "0": 0.4, "1": 0.6 },
        legend: { "0": "Low", "1": "High" },
      },
    },
    usage: { input_tokens: 12, output_tokens: 0 as const },
  }
  expect(validateSystemOne(request, output)).toEqual(output)
  const invalid = [
    { ...output, answers: { ...output.answers, route: { type: "noul", noul: 1 } } },
    { ...output, answers: { ...output.answers, route: { ...output.answers.route, choice: "b" } } },
    {
      ...output,
      answers: { ...output.answers, route: { ...output.answers.route, confidence: 1 } },
    },
    { ...output, answers: { ...output.answers, score: { ...output.answers.score, score: 9 } } },
    {
      ...output,
      answers: {
        ...output.answers,
        score: { ...output.answers.score, legend: { "0": "Invented", "1": "High" } },
      },
    },
    { ...output, answers: { ...output.answers, other: output.answers.route } },
  ]
  for (const result of invalid) expect(() => validateSystemOne(request, result)).toThrow()
  const client = systemOneClient({ systemOne: async () => ({ ...output, answers: {} }) })
  await expect(client.systemOne(request)).rejects.toThrow("names")
})

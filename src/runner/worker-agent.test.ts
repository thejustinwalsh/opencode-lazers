import { expect, test } from "bun:test"
import { attemptWorkerAgent, matchesAttemptWorkerAgent } from "./worker-agent.ts"

const legacyPolicy = {
  model: { providerID: "openai", id: "gpt-6-luna", variant: "max" },
  repairAttempt: false,
}

test("legacy attempts without selection recover only the original Implementor role", () => {
  const policy = JSON.stringify(legacyPolicy)

  expect(attemptWorkerAgent(policy)).toBe("lazers-implementor")
  expect(matchesAttemptWorkerAgent("lazers-implementor", policy)).toBe(true)
  expect(matchesAttemptWorkerAgent("auditor", policy)).toBe(false)
})

test("explicit built-in and custom agent IDs remain exact", () => {
  for (const agent of ["auditor", "project-reviewer"]) {
    const policy = JSON.stringify({ ...legacyPolicy, agent })

    expect(attemptWorkerAgent(policy)).toBe(agent)
    expect(matchesAttemptWorkerAgent(agent, policy)).toBe(true)
    expect(matchesAttemptWorkerAgent("lazers-implementor", policy)).toBe(false)
  }
})

test("invalid or incomplete policies never infer Implementor ownership", () => {
  const invalidPolicies = [
    "{",
    "null",
    "[]",
    "{}",
    JSON.stringify({ model: legacyPolicy.model }),
    JSON.stringify({ ...legacyPolicy, model: { providerID: "", id: "model" } }),
    ...[null, "", 7, {}, "x".repeat(201)].map((agent) =>
      JSON.stringify({ ...legacyPolicy, agent }),
    ),
  ]

  for (const policy of invalidPolicies) {
    expect(attemptWorkerAgent(policy)).toBeUndefined()
    expect(matchesAttemptWorkerAgent("lazers-implementor", policy)).toBe(false)
  }
})

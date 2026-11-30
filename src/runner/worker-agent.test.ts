import { expect, test } from "bun:test"
import { attemptWorkerAgent, matchesAttemptWorkerAgent } from "./worker-agent.ts"

const legacyPolicy = {
  model: { providerID: "openai", id: "gpt-6-luna", variant: "max" },
  repairAttempt: false,
}

test("omitted attempt selection recovers Implementor only from an Implementor plan", () => {
  for (const policy of ["{}", JSON.stringify(legacyPolicy)]) {
    for (const plan of ["{}", '{"workerAgent":"lazers-implementor"}']) {
      expect(attemptWorkerAgent(policy, plan)).toBe("lazers-implementor")
      expect(matchesAttemptWorkerAgent("lazers-implementor", policy, plan)).toBe(true)
      expect(matchesAttemptWorkerAgent("auditor", policy, plan)).toBe(false)
    }
    expect(attemptWorkerAgent(policy)).toBeUndefined()
    for (const plan of [
      "{",
      "[]",
      "null",
      ...["auditor", "project-reviewer", null, "", 7].map((workerAgent) =>
        JSON.stringify({ workerAgent }),
      ),
    ]) {
      expect(attemptWorkerAgent(policy, plan)).toBeUndefined()
      expect(matchesAttemptWorkerAgent("lazers-implementor", policy, plan)).toBe(false)
    }
  }
})

test("explicit built-in and custom agent IDs remain exact", () => {
  for (const agent of ["auditor", "project-reviewer"]) {
    const policy = JSON.stringify({ ...legacyPolicy, agent })

    expect(attemptWorkerAgent(policy, "{}")).toBe(agent)
    expect(matchesAttemptWorkerAgent(agent, policy, "{}")).toBe(true)
    expect(matchesAttemptWorkerAgent("lazers-implementor", policy, "{}")).toBe(false)
  }
})

test("malformed policies and explicit invalid selections never fall back", () => {
  const invalidPolicies = [
    "{",
    "null",
    "[]",
    ...[null, "", 7, {}, "x".repeat(201)].map((agent) =>
      JSON.stringify({ ...legacyPolicy, agent }),
    ),
  ]

  for (const policy of invalidPolicies) {
    expect(attemptWorkerAgent(policy, "{}")).toBeUndefined()
    expect(matchesAttemptWorkerAgent("lazers-implementor", policy, "{}")).toBe(false)
  }
})

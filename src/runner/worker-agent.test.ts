import { workerTaskAssignment } from "./worker-agent.ts"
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

test("a brief follows both the bound role and its repair phase", () => {
  const repair = { interrupted: true, defect: "Delimiter handling loses the final field" }
  for (const [agent, action] of [
    ["auditor", "Audit"],
    ["lazers-implementor", "Repair"],
    ["lazers-verifier", "Verify"],
  ]) {
    const text = workerTaskAssignment(agent!, "LZ-4", "/task", repair)
    expect(text).toStartWith(`${action} task LZ-4 in /task`)
    expect(text).toContain("Continue the interrupted repair")
    expect(text).toContain(repair.defect)
    expect(text).toContain("lz-get-task")
  }
})

test("a task-bound Architect receives an Architect turn brief", () => {
  const text = workerTaskAssignment("architect", "LZ-9", "/task")
  expect(text).toStartWith("Work on task LZ-9 in /task as the bound Architect.")
  expect(text).toContain("lz-get-task")
  expect(text).toContain("assigned completion tool")
  expect(text).toContain("do not dispatch a separate worker")
})

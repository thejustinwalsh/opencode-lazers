import { expect, test } from "bun:test"
import { PACKAGED_AGENT_INSTRUCTIONS } from "./packaged-instructions.ts"
import { composePackagedAgentSystem, nativeAgentSystem } from "./system-composition.ts"

test("packaged bases compose with native system text once across transform replay", () => {
  const native = "Keep the local project's conventions."
  const first = composePackagedAgentSystem(
    "architect",
    PACKAGED_AGENT_INSTRUCTIONS.architect,
    native,
  )
  const replay = composePackagedAgentSystem(
    "architect",
    PACKAGED_AGENT_INSTRUCTIONS.architect,
    first,
  )

  expect(replay).toBe(first)
  expect(replay.match(/<!-- lazers:packaged-agent:architect:start -->/g)).toHaveLength(1)
  expect(nativeAgentSystem("architect", replay)).toBe(native)
  expect(replay).toContain(PACKAGED_AGENT_INSTRUCTIONS.architect)
})

test("native system text without a packaged role remains native-only", () => {
  const system = "A custom native agent's original system text."
  expect(nativeAgentSystem("auditor", system)).toBe(system)
})

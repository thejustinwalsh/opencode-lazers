import { expect, test } from "bun:test"
import { applyAgentRoute } from "./agent-route-apply.ts"

test("applying an explicit agent route preserves the exact provider, model and native effort", () => {
  const agent: { model?: unknown } = {}
  const route = { providerID: "configured-provider", id: "configured/model", variant: "high" }
  applyAgentRoute(agent, route)
  expect(agent.model).toEqual(route)
})

test("applying a route without effort replaces the previous route rather than retaining stale effort", () => {
  const agent: { model?: unknown } = {
    model: { providerID: "old-provider", id: "old-model", variant: "high" },
  }
  applyAgentRoute(agent, { providerID: "configured-provider", id: "configured/model" })
  expect(agent.model).toEqual({ providerID: "configured-provider", id: "configured/model" })
})

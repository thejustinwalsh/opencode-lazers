import { expect, test } from "bun:test"
import { Agent } from "@opencode/schema/agent"
import type { AgentEditor } from "@opencode/plugin/effect/agent"
import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import {
  nativeWorkerEligibility,
  projectCanonicalWorkerAgents,
  requireCanonicalWorkerAgent,
} from "./native.ts"
import { attemptWorkerAgent, matchesAttemptWorkerAgent, workerAgent } from "../worker-agent.ts"

function definition(
  id: string,
  mode: "subagent" | "all" | "primary",
  additions: Record<string, unknown> = {},
) {
  return {
    ...Agent.Info.default(Agent.ID.make(id)),
    name: Agent.Name.make(`Name ${id}`),
    mode,
    ...additions,
  } as Agent.Info
}

test("native worker eligibility accepts subagent/all and refuses primary or mismatched IDs", () => {
  expect(
    nativeWorkerEligibility(definition("native-reviewer", "subagent"), "native-reviewer"),
  ).toBe(null)
  expect(nativeWorkerEligibility(definition("native-reviewer", "all"), "native-reviewer")).toBe(
    null,
  )
  expect(
    nativeWorkerEligibility(definition("native-reviewer", "primary"), "native-reviewer"),
  ).toContain("primary-only")
  expect(
    nativeWorkerEligibility(definition("another-agent", "subagent"), "native-reviewer"),
  ).toContain("returned another-agent")
})

test("the built-in Architect may run a task-bound turn, but arbitrary primary agents cannot", () => {
  expect(nativeWorkerEligibility(definition("architect", "primary"), "architect")).toBe(null)
  expect(
    nativeWorkerEligibility(definition("project-primary", "primary"), "project-primary"),
  ).toContain("primary-only")
})

test("worker selection defaults only when omitted and attempt ownership needs the frozen exact ID", () => {
  expect(workerAgent()).toBe("lazers-implementor")
  expect(workerAgent("project-reviewer")).toBe("project-reviewer")
  expect(() => workerAgent(null)).toThrow()
  const policy = JSON.stringify({ agent: "project-reviewer" })
  expect(attemptWorkerAgent(policy)).toBe("project-reviewer")
  expect(matchesAttemptWorkerAgent("project-reviewer", policy)).toBe(true)
  expect(matchesAttemptWorkerAgent("lazers-implementor", policy)).toBe(false)
  expect(matchesAttemptWorkerAgent("project-reviewer", "{}")).toBe(false)
})

test("canonical lookup uses the requested native location and refuses missing or disabled IDs", async () => {
  const canonical = definition("native-reviewer", "subagent")
  const locations: unknown[] = []
  const ctx = {
    agent: {
      list: (input: unknown) => {
        locations.push(input)
        return Effect.succeed({ location: {} as never, data: [canonical] })
      },
    },
  } as unknown as Pick<Plugin.Context, "agent">

  expect(await requireCanonicalWorkerAgent(ctx, "native-reviewer", "/canonical")).toBe(canonical)
  expect(locations).toEqual([{ location: { directory: "/canonical" } }])
  await expect(
    requireCanonicalWorkerAgent(ctx, "disabled-or-missing", "/canonical"),
  ).rejects.toThrow('Native worker agent "disabled-or-missing" is missing or disabled')
})

test("worktree projection copies canonical settings without changing helper permissions", () => {
  const canonicalModel = {
    providerID: "native-provider",
    id: "native-model",
    variant: "native-effort",
  }
  const original = definition("native-reviewer", "all", {
    model: canonicalModel,
    system: "Canonical local instructions.",
    instructions: { selected: "Selected only.", unselected: "Stopped." },
    hidden: false,
    request: {
      settings: { timeout: 321, customSetting: "keep" },
      headers: { "x-native": "preserve" },
      body: { nativeFlag: true },
    },
    permissions: [{ action: "edit", resource: "review/**", effect: "ask" }],
  })
  const primary = definition("primary-only", "primary")
  const local = Agent.Info.default(Agent.ID.make("native-reviewer"))
  const transformed = new Map<string, Agent.Info>([["native-reviewer", local]])
  const editor = {
    update(id: string, update: (agent: Agent.Info) => void) {
      const target = transformed.get(id) ?? Agent.Info.default(Agent.ID.make(id))
      update(target)
      transformed.set(id, target)
    },
  } as unknown as AgentEditor
  const selectedRoute = {
    providerID: "mapped-provider",
    id: "mapped-model",
    variant: "future-effort",
  }

  projectCanonicalWorkerAgents(editor, [original, primary], (id) =>
    id === "native-reviewer" ? { route: selectedRoute, scope: "project", revision: 1 } : null,
  )

  expect(transformed.get("native-reviewer")).toMatchObject({
    id: "native-reviewer",
    mode: "all",
    hidden: false,
    model: {
      providerID: selectedRoute.providerID,
      id: selectedRoute.id,
      variant: selectedRoute.variant,
    },
    system: "Canonical local instructions.",
    instructions: { selected: "Selected only.", unselected: "Stopped." },
    request: original.request,
    permissions: original.permissions,
  })
  expect(transformed.has("primary-only")).toBe(false)
  expect(JSON.parse(JSON.stringify(original.model))).toEqual(canonicalModel)
  expect(original.permissions).toEqual([{ action: "edit", resource: "review/**", effect: "ask" }])
})

test("worktree projection permits only the built-in Architect among primary definitions", () => {
  const architect = definition("architect", "primary", { system: "Canonical Architect" })
  const arbitrary = definition("primary-only", "primary", { system: "Do not project" })
  const transformed = new Map<string, Agent.Info>()
  const editor = {
    update(id: string, update: (agent: Agent.Info) => void) {
      const target = transformed.get(id) ?? Agent.Info.default(Agent.ID.make(id))
      update(target)
      transformed.set(id, target)
    },
  } as unknown as AgentEditor

  projectCanonicalWorkerAgents(editor, [architect, arbitrary])

  expect(transformed.get("architect")).toMatchObject({
    id: "architect",
    mode: "primary",
    system: "Canonical Architect",
  })
  expect(transformed.has("primary-only")).toBe(false)
})

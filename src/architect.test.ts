import { expect, test } from "bun:test"
import { Agent } from "@opencode/plugin/effect"
import type { AgentEditor } from "@opencode/plugin/effect/agent"
import { Effect } from "effect"
import type { Types } from "effect"
import { architect, registerArchitect } from "./architect.ts"

test("the packaged definition registers a missing primary agent and isolates transform replays", async () => {
  const agents = new Map<string, Types.DeepMutable<Agent.Info>>()
  const editor: AgentEditor = {
    list: () => [...agents.values()],
    get: (id) => agents.get(id),
    default: () => {},
    remove: (id) => {
      agents.delete(id)
    },
    update: (id, update) => {
      const agent = agents.get(id) ?? structuredClone(Agent.Info.default(Agent.ID.make(id)))
      update(agent)
      agents.set(id, agent)
    },
  }
  const ctx = {
    agent: {
      transform: (callback: (editor: AgentEditor) => void) =>
        Effect.sync(() => {
          callback(editor)
          return { dispose: Effect.void }
        }),
    },
  }
  await Effect.runPromise(Effect.scoped(registerArchitect(ctx)))
  const first = agents.get("architect")!
  expect(first.mode).toBe("primary")
  expect(first.hidden).toBe(false)
  expect(first.color).toBe("#6c8cff")
  expect(first.system).toBeTruthy()
  expect(first.steps).toBeUndefined()
  expect(first.model).toBeUndefined()
  expect(first.permissions).toEqual(architect.permissions.map((rule) => ({ ...rule })))
  expect(first.permissions).toEqual(Agent.Info.default(Agent.ID.make("architect")).permissions)
  expect(first.permissions).toContainEqual({ action: "*", resource: "*", effect: "allow" })
  expect(first.permissions.some((rule) => rule.effect === "deny")).toBe(false)
  expect(first.system).toContain("normal OpenCode tools")
  expect(first.system).toContain("Ask a focused question")
  expect(first.system).toMatch(/repository\s+map/)
  expect(first.system).not.toContain("lz-project-refresh")
  expect(first.system).not.toContain("lz-project-index")
  expect(first.system).not.toContain("lz-project-read")
  expect(first.system).toContain("lz-worker-catalog")
  expect(first.system).toContain("lz-verify-task")
  expect(first.system).toContain("lz-submit-task")
  expect(first.system).toContain("lz-submit-plan")
  expect(first.system).toContain("lz-plan-command")
  expect(first.system).toContain("workerModel: {providerID, id, variant?}")
  expect(first.system).toContain("small-refactoring")
  expect(first.system).toContain("Runtime owns admission")
  expect(first.system).toContain("Evidence is passing")
  expect(first.system).toContain("Worker reports annotate execution")

  first.permissions.push({ action: "edit", resource: "*", effect: "allow" })
  first.request.body.changed = true
  await Effect.runPromise(Effect.scoped(registerArchitect(ctx)))
  expect(agents.size).toBe(1)
  expect(agents.get("architect")!.permissions).toContainEqual({
    action: "edit",
    resource: "*",
    effect: "allow",
  })
  expect(agents.get("architect")!.request.body.changed).toBe(true)
  expect(
    agents.get("architect")!.system!.match(/<!-- lazers:packaged-agent:architect:start -->/g),
  ).toHaveLength(1)
})

test("Architect registration composes the packaged base without resetting native settings", async () => {
  const agent: Types.DeepMutable<Agent.Info> = structuredClone(
    Agent.Info.default(Agent.ID.make("architect")),
  )
  agent.system = "Use this project's preferred vocabulary."
  agent.model = { providerID: "custom", id: "chosen", variant: "deep" } as never
  agent.request.headers["x-native"] = "preserved"
  agent.request.body.native = { keep: true }
  agent.permissions = [{ action: "edit", resource: "src/**", effect: "ask" }]
  const editor: AgentEditor = {
    list: () => [agent],
    get: () => agent,
    default: () => {},
    remove: () => {},
    update: (_id, update) => update(agent),
  }
  const ctx = {
    agent: {
      transform: (callback: (editor: AgentEditor) => void) =>
        Effect.sync(() => {
          callback(editor)
          return { dispose: Effect.void }
        }),
    },
  }

  await Effect.runPromise(Effect.scoped(registerArchitect(ctx)))
  expect(agent.system).toContain("Use this project's preferred vocabulary.")
  expect(agent.system).toContain("Runtime owns admission")
  expect(agent.permissions).toEqual([{ action: "edit", resource: "src/**", effect: "ask" }])
  expect(agent.request.headers).toEqual({ "x-native": "preserved" })
  expect(agent.request.body.native).toEqual({ keep: true })
  expect(agent.model).toMatchObject({ providerID: "custom", id: "chosen", variant: "deep" })
  expect(agent.color).toBe(architect.color)
})

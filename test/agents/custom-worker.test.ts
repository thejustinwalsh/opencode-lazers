import { expect, test } from "bun:test"
import { Agent } from "@opencode/schema/agent"
import type { Agent as AgentSchema } from "@opencode/schema/agent"
import type { AgentEditor } from "@opencode/plugin/effect/agent"
import type { SystemPart } from "@opencode/ai/effect"
import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { openStream } from "../../src/streams/client.ts"
import { ModelMappingStore } from "../../src/models/mapping-store.ts"
import { readerPool } from "../../src/streams/pool.ts"
import { trajectoryAttemptsSource } from "../../src/streams/sources/trajectory.ts"
import { ensureTranscriptMetaSchema } from "../../src/transcript-meta/schema.ts"
import { makeFixture, taskID } from "../trajectory/fixture.ts"
import type { PlanInput } from "../../src/runner/schema.ts"
import { projectCurrentSupplement } from "../../src/agents/supplement-request.ts"
import {
  canonicalNativeAgents,
  projectCanonicalWorkerAgents,
} from "../../src/runner/agents/native.ts"
import { fixture, runPlan, useRuntimeFixtureCleanup } from "../../src/runner/runtime.fixture.ts"
import { nativeHost } from "../../src/runner/native.ts"

useRuntimeFixtureCleanup()

const agentID = "project-reviewer"

const route = (name: string) => ({
  providerID: `native-provider-${name}`,
  id: `native-model-${name}`,
  variant: `native-effort-${name}`,
})

function definition(id: string, mode: "subagent" | "all" | "primary" = "all"): AgentSchema.Info {
  return {
    ...Agent.Info.default(Agent.ID.make(id)),
    name: Agent.Name.make(`Native ${id}`),
    mode,
    hidden: false,
    model: route("canonical"),
    system: "Canonical local system instructions.",
    instructions: { selected: "Selected instructions.", unselected: "Switched-away instructions." },
    request: {
      settings: { timeout: 456, nativeSetting: "preserve" },
      headers: { "x-native-agent": "preserve" },
      body: { nativeFlag: true },
    },
    permissions: [{ action: "edit", resource: "review/**", effect: "ask" }],
  } as unknown as AgentSchema.Info
}

test("scheduled custom workers keep exact identity and read the route at dispatch", async () => {
  const admitted = route("admitted")
  const current = route("current")
  const f = fixture({
    shared: true,
    workerAgent: agentID,
    personas: ["systems"],
    taskFiles: [{ name: "worker", path: "worker.txt" }],
  })
  f.host.workerModel = async (selected) => {
    expect(selected).toBe(agentID)
    return admitted
  }
  await runPlan(f)
  f.host.workerModel = async (selected) => {
    expect(selected).toBe(agentID)
    return current
  }

  await f.runtime.tick()

  const attempt = f.store.attempts(f.receipt.planID)[0]!
  const policy = JSON.parse(attempt.policy)
  expect(policy).toMatchObject({
    agent: agentID,
    model: current,
    routeDecision: {
      source: "native-agent-selection",
      agentID,
      route: current,
    },
  })
  expect(f.sessions.get(attempt.session_id)?.agent).toBe(agentID)
  expect(JSON.parse(f.store.plan(f.receipt.planID)!.model!)).toEqual(admitted)
})

test("custom-worker persona mappings outrank its current native route", async () => {
  const admitted = route("admitted")
  const native = route("current-native")
  const mapped = route("mapped-persona")
  const f = fixture({
    shared: true,
    workerAgent: agentID,
    personas: ["systems"],
    taskFiles: [{ name: "worker", path: "worker.txt" }],
  })
  new ModelMappingStore(f.repository).update({
    target: { scope: "project" },
    persona: "systems",
    expectedRevision: 0,
    route: mapped,
  })
  const nativeRoutes: NonNullable<PlanInput["workerModel"]>[] = []
  const create = f.host.create
  f.host.workerModel = async () => admitted
  f.host.create = async (input) => {
    nativeRoutes.push(input.model)
    await create(input)
  }

  await runPlan(f)
  f.host.workerModel = async () => native
  await f.runtime.tick()

  const attempt = f.store.attempts(f.receipt.planID)[0]!
  expect(f.sessions.get(attempt.session_id)?.agent).toBe(agentID)
  expect(nativeRoutes).toEqual([mapped])
  expect(JSON.parse(attempt.policy)).toMatchObject({
    agent: agentID,
    model: mapped,
    routeDecision: {
      source: "project-mapping",
      route: mapped,
    },
  })
  expect(JSON.parse(f.store.plan(f.receipt.planID)!.model!)).toEqual(admitted)
})

test("the exact systems agent and the systems task persona route independently at dispatch", async () => {
  const selected = "systems"
  const native = route("agent-shared")
  const mapped = route("task-persona")
  const f = fixture({
    shared: true,
    workerAgent: selected,
    personas: ["systems"],
    taskFiles: [{ name: "worker", path: "worker.txt" }],
  })
  const mappings = new ModelMappingStore(f.repository)
  mappings.overwrite({
    target: { scope: "shared" },
    persona: selected,
    subjectKind: "native-agent",
    route: native,
  })
  const taskID = f.tasks[0]!.id
  mappings.overwrite({ target: { scope: "task", taskID }, persona: selected, route: mapped })
  f.host.workerModel = nativeHost(
    {
      agent: {
        get: (input: { agentID: string }) => {
          expect(input.agentID).toBe(selected)
          return Effect.succeed({ data: definition(selected) })
        },
      },
    } as unknown as Plugin.Context,
    f.repository,
  ).workerModel
  await runPlan(f)
  expect(JSON.parse(f.store.plan(f.receipt.planID)!.model!)).toEqual(native)
  await f.runtime.tick()
  const attempt = f.store.attempts(f.receipt.planID)[0]!
  expect(f.sessions.get(attempt.session_id)?.agent).toBe(selected)
  expect(JSON.parse(attempt.policy)).toMatchObject({
    agent: selected,
    model: mapped,
    routeDecision: { source: "task-mapping", route: mapped },
  })
})

test("canonical native definitions, routes and supplements project into a worktree unchanged", async () => {
  const canonical = definition(agentID)
  const locations: string[] = []
  const ctx = {
    agent: {
      list: (input: { location: { directory: string } }) => {
        locations.push(input.location.directory)
        return Effect.succeed({ location: {} as never, data: [canonical] })
      },
    },
  } as unknown as Pick<Plugin.Context, "agent">
  const projected = new Map<string, AgentSchema.Info>()
  const editor = {
    update(id: string, update: (agent: AgentSchema.Info) => void) {
      const target = projected.get(id) ?? Agent.Info.default(Agent.ID.make(id))
      update(target)
      projected.set(id, target)
    },
  } as unknown as AgentEditor
  const mapped = route("mapped")

  const definitions = await canonicalNativeAgents(ctx, "/canonical")
  projectCanonicalWorkerAgents(editor, definitions, (selected) =>
    selected === agentID ? { route: mapped, scope: "project", revision: 3 } : null,
  )

  expect(locations).toEqual(["/canonical"])
  expect(projected.get(agentID)).toMatchObject({
    id: agentID,
    name: `Native ${agentID}`,
    mode: "all",
    hidden: false,
    model: mapped,
    system: "Canonical local system instructions.",
    instructions: {
      selected: "Selected instructions.",
      unselected: "Switched-away instructions.",
    },
    request: canonical.request,
    permissions: canonical.permissions,
  })
  expect(JSON.parse(JSON.stringify(canonical.model))).toEqual(route("canonical"))

  const nativeInstructions: SystemPart = {
    type: "text",
    text: "Canonical local system instructions.",
    metadata: {
      experimental: {
        instructions: [
          { key: "native-agent-system", text: "Canonical local system instructions." },
        ],
      },
    },
  }
  const system = [nativeInstructions]
  projectCurrentSupplement(
    system,
    "api/lazers-project-agent-supplement",
    "Canonical saved supplement",
  )
  expect(system.map((part) => part.text)).toEqual([
    "Canonical local system instructions.",
    "Canonical saved supplement",
  ])
  projectCurrentSupplement(system, "api/lazers-project-agent-supplement", null)
  expect(system).toEqual([nativeInstructions])
})

test("trajectory attempts expose the exact custom agent frozen in attempt policy", async () => {
  const f = makeFixture()
  const pool = readerPool(f.repository.path, { workers: 1 })
  try {
    f.store.atomic((db) =>
      db
        .query("UPDATE runner_attempts SET policy=json_set(policy,'$.agent',?) WHERE plan_id=?")
        .run(agentID, f.receipt.planID),
    )
    ensureTranscriptMetaSchema(f.repository)
    await f.index()
    const stream = openStream(pool, trajectoryAttemptsSource, {
      filter: {
        projectDirectory: f.directory,
        scope: { kind: "project" as const, sessionID: "ses-owner" },
        taskID,
      },
      order: "number",
      window: 10,
      transport: "copy",
    })
    try {
      await stream.ready()
      expect(stream.items.map((attempt) => attempt.agent_id)).toEqual([agentID, agentID])
    } finally {
      stream.close()
    }
  } finally {
    await pool.close()
    f.close()
  }
})

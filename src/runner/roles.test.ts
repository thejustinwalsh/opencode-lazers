import { expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import { Agent } from "@opencode/plugin/effect"
import type { Plugin } from "@opencode/plugin/effect"
import { DateTime, Effect, Queue, Stream } from "effect"
import workerInstructions from "../implementor.md" with { type: "text" }
import { delegationTool, registerWorker } from "./roles.ts"
import type { DelegatedAgentCapacity } from "./delegated-agent-capacity.ts"
import type { RunnerStore } from "./store.ts"

test("worker personas retain read-only catalog access but cannot delegate", async () => {
  const model = { providerID: "custom-provider", id: "selected", variant: "deep" }
  const customRule = { action: "edit", resource: "protected/**", effect: "ask" }
  const externalRule = {
    action: "edit",
    resource: "/authorized/runntime/packages/runntime/src/zoo/**",
    effect: "ask",
  }
  const agent = {
    model,
    system: "Native Implementor instructions.",
    request: {
      settings: { timeout: 123 },
      headers: { "x-native": "preserve" },
      body: { keep: true },
    },
    steps: 7,
    permissions: [customRule] as unknown[],
  }
  const auditor = { permissions: [externalRule] as unknown[], model: undefined as unknown }
  const verifier = { permissions: [] as unknown[], model: undefined as unknown }
  const legacy: Record<string, { permissions: unknown[]; hidden?: boolean }> = {
    "lazers-verifier": { permissions: [externalRule] },
    "lazers-implementor": { permissions: [] },
  }
  let contextHook: ((context: never) => Effect.Effect<void>) | undefined
  let executeHook: ((call: never) => Effect.Effect<void>) | undefined
  let activeAssignment = true
  const store = {
    repository: {
      path: "/synthetic/roles.sqlite",
      projectDirectory: "/work",
      read: (run: (db: never) => unknown) =>
        run({
          query: () => ({
            get: (sessionID: string) =>
              sessionID === "ses_integration_auditor" ? { present: 1 } : null,
          }),
        } as never),
    },
    atomic: (run: (db: never) => unknown) =>
      run({
        query: () => ({
          get: () =>
            activeAssignment
              ? { id: "attempt", task_id: "task", tool_count: 0, retry_count: 0 }
              : null,
          run: () => {},
        }),
      } as never),
  } as unknown as RunnerStore
  const ctx = {
    location: { directory: "/work" },
    agent: {
      transform: (transform: (editor: unknown) => void) =>
        Effect.sync(() =>
          transform({
            get: (id: string) => (id === "implementor" ? agent : legacy[id]),
            update: (id: string, update: (value: unknown) => void) =>
              update(
                legacy[id] ?? (id === "auditor" ? auditor : id === "verifier" ? verifier : agent),
              ),
          }),
        ),
    },
    session: {
      hook: (name: string, callback: (context: never) => Effect.Effect<void>) => {
        if (name === "context") contextHook = callback
        return Effect.void
      },
    },
    tool: {
      hook: (_name: string, callback: (call: never) => Effect.Effect<void>) => {
        executeHook = callback
        return Effect.void
      },
    },
  } as unknown as Plugin.Context

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* registerWorker(ctx, store, (id) =>
          id === "verifier"
            ? {
                route: { providerID: "custom-provider", id: "fast-model", variant: "low" },
                scope: "project",
                revision: 1,
              }
            : null,
        )
      }),
    ),
  )
  expect(auditor).toMatchObject({
    model: { providerID: "opencode-go", id: "muse-spark-1.3-contributor" },
    name: "Auditor",
    mode: "subagent",
    hidden: true,
  })
  expect(verifier).toMatchObject({
    name: "Verifier",
    mode: "subagent",
    hidden: true,
    model: { providerID: "custom-provider", id: "fast-model", variant: "low" },
  })
  expect(legacy["lazers-verifier"]?.hidden).toBe(true)
  expect(verifier.permissions).toContainEqual(externalRule)
  expect(verifier).toHaveProperty(
    "system",
    expect.stringContaining("Verify the assigned behavior in the running product"),
  )
  expect(auditor).toHaveProperty("system", expect.stringContaining("lz-fallow-report"))
  expect(auditor).toHaveProperty("system", expect.stringContaining(workerInstructions.trim()))
  expect(agent.model).toEqual(model)
  expect(agent.system).toContain("Native Implementor instructions.")
  expect(agent.request).toEqual({
    settings: { timeout: 123 },
    headers: { "x-native": "preserve" },
    body: { keep: true },
  })
  expect(agent.steps).toBeUndefined()
  expect(agent.permissions).toContainEqual({ action: "*", resource: "*", effect: "allow" })
  expect(agent.permissions).toContainEqual({ action: "read", resource: "*.env", effect: "ask" })
  expect(agent.permissions).toContainEqual(customRule)
  expect(auditor.permissions).toContainEqual(externalRule)
  for (const role of [agent, auditor]) {
    expect(role.permissions).toContainEqual({ action: "subagent", resource: "*", effect: "deny" })
    expect(role.permissions).toContainEqual({
      action: "lz-fallow-config-set",
      resource: "*",
      effect: "deny",
    })
  }
  for (const role of [agent, auditor])
    for (const action of [
      "lz-project-profile",
      "lz-plan-draft",
      "lz-plan-review",
      "lz-plan-resolve",
      "lz-stack",
    ])
      expect(role.permissions).toContainEqual({ action, resource: "*", effect: "deny" })
  // The Implementor may self-check with lz-fallow-audit; the config setter stays out of its hands.
  expect(agent.permissions).not.toContainEqual({
    action: "lz-fallow-audit",
    resource: "*",
    effect: "deny",
  })
  expect(agent.permissions).toContainEqual({
    action: "lz-fallow-config-set",
    resource: "*",
    effect: "deny",
  })
  expect(auditor.permissions).not.toContainEqual({
    action: "lz-fallow-audit",
    resource: "*",
    effect: "deny",
  })
  const permissionsBeforeReplay = structuredClone(agent.permissions)
  const auditorPermissionsBeforeReplay = structuredClone(auditor.permissions)
  await Effect.runPromise(Effect.scoped(registerWorker(ctx, store)))
  expect(agent.permissions).toEqual(permissionsBeforeReplay)
  expect(auditor.permissions).toEqual(auditorPermissionsBeforeReplay)
  expect(agent.system).toContain(workerInstructions.trim())
  expect(agent.system).toContain("Native Implementor instructions.")
  expect(agent.system!.match(/<!-- lazers:packaged-agent:implementor:start -->/g)).toHaveLength(1)
  expect(agent.permissions).not.toContainEqual({
    action: "lz-worker-catalog",
    resource: "*",
    effect: "deny",
  })
  const context = {
    sessionID: "ses_worker",
    tools: {
      read: {},
      edit: {},
      bash: {},
      "subagent.list": {},
      "lz-worker-catalog": {},
      "lz-plan-command": {},
      "lz-plan-task": {},
      "lz-integration-review": {},
    },
  }
  await Effect.runPromise(contextHook!(context as never))
  expect(delegationTool("subagent.list")).toBe(true)
  expect(delegationTool("lz-worker-catalog")).toBe(false)
  expect(Object.keys(context.tools)).toEqual([
    "read",
    "edit",
    "bash",
    "lz-worker-catalog",
    "lz-integration-review",
  ])
  await Effect.runPromise(
    executeHook!({
      sessionID: "ses_worker",
      agent: Agent.ID.make("implementor"),
      tool: "bash",
    } as never),
  )
  await Effect.runPromise(
    executeHook!({
      sessionID: "ses_worker",
      agent: Agent.ID.make("implementor"),
      tool: "lz-worker-catalog",
    } as never),
  )
  await expect(
    Effect.runPromise(
      executeHook!({
        sessionID: "ses_worker",
        agent: Agent.ID.make("implementor"),
        tool: "subagent.list",
      } as never),
    ),
  ).rejects.toThrow("Only the LAZERS runtime may dispatch agents")
  await expect(
    Effect.runPromise(
      executeHook!({
        sessionID: "ses_worker",
        agent: Agent.ID.make("architect"),
        tool: "lz-plan-command",
      } as never),
    ),
  ).rejects.toThrow("Only the LAZERS runtime may dispatch agents")
  await expect(
    Effect.runPromise(
      executeHook!({
        sessionID: "ses_worker",
        agent: Agent.ID.make("architect"),
        tool: "lz-plan-task",
      } as never),
    ),
  ).rejects.toThrow("Only the LAZERS runtime may dispatch agents")
  await expect(
    Effect.runPromise(
      executeHook!({
        sessionID: "ses_worker",
        agent: Agent.ID.make("architect"),
        tool: "lz-integration-review",
        input: { action: "start" },
      } as never),
    ),
  ).rejects.toThrow("Only the LAZERS runtime may dispatch agents")
  await expect(
    Effect.runPromise(
      executeHook!({
        sessionID: "ses_worker",
        agent: Agent.ID.make("architect"),
        tool: "lz-integration-review",
        input: { action: "inspect" },
      } as never),
    ),
  ).resolves.toBeUndefined()
  await expect(
    Effect.runPromise(
      executeHook!({
        sessionID: "ses_auditor",
        agent: Agent.ID.make("auditor"),
        tool: "subagent.list",
      } as never),
    ),
  ).rejects.toThrow("Only the LAZERS runtime may dispatch agents")

  activeAssignment = false
  for (const tool of ["edit", "bash"]) {
    await expect(
      Effect.runPromise(
        executeHook!({
          sessionID: "ses_worker",
          agent: Agent.ID.make("implementor"),
          tool,
        } as never),
      ),
    ).rejects.toThrow("This worker requires an admitted runtime assignment")
  }
  for (const tool of ["lz-plan-task", "lz-integration-review"])
    await expect(
      Effect.runPromise(
        executeHook!({
          sessionID: "ses_standalone_architect",
          agent: Agent.ID.make("architect"),
          tool,
        } as never),
      ),
    ).resolves.toBeUndefined()
  for (const agent of [
    "auditor",
    "verifier",
    "implementor",
    "lazers-verifier",
    "lazers-implementor",
  ])
    await expect(
      Effect.runPromise(
        executeHook!({
          sessionID: "ses_standalone_architect",
          agent: Agent.ID.make("architect"),
          tool: "subagent",
          input: { agent, description: "Review the task" },
        } as never),
      ),
    ).rejects.toThrow("through the task runtime")
  for (const tool of ["read", "grep", "edit", "shell", "lz-report-integration-review"])
    await expect(
      Effect.runPromise(
        executeHook!({
          sessionID: "ses_direct_auditor",
          agent: Agent.ID.make("auditor"),
          tool,
        } as never),
      ),
    ).rejects.toThrow("Auditor requires a runtime-assigned task or integration review")
  // A managed integration Auditor is not a runner task assignment. Its report tool remains
  // reachable through the integration-review authority instead of being mistaken for a stale
  // task worker.
  await expect(
    Effect.runPromise(
      executeHook!({
        sessionID: "ses_integration_auditor",
        agent: Agent.ID.make("auditor"),
        tool: "lz-report-integration-review",
      } as never),
    ),
  ).resolves.toBeUndefined()
  // A custom delegated worker keeps ordinary native tools; only an exact active assignment gets
  // the runtime's delegation guard.
  await expect(
    Effect.runPromise(
      executeHook!({
        sessionID: "ses_custom_worker",
        agent: Agent.ID.make("project-reviewer"),
        tool: "edit",
      } as never),
    ),
  ).resolves.toBeUndefined()
  await expect(
    Effect.runPromise(
      executeHook!({
        sessionID: "ses_completed_auditor",
        agent: Agent.ID.make("auditor"),
        tool: "edit",
      } as never),
    ),
  ).rejects.toThrow("Auditor requires a runtime-assigned task or integration review")
})

test("registered native helper hooks admit only LAZERS parents and bind failed children by identity", async () => {
  const eventQueue = Effect.runSync(Queue.unbounded<unknown>())
  const admitted: unknown[] = []
  const createdBindings: unknown[] = []
  const childBindings: Array<{ requestID: string; sessionID: string }> = []
  const releasedChildren: string[] = []
  let schedulerWakes = 0
  let resolveCreatedBinding!: () => void
  const createdBinding = new Promise<void>((resolve) => {
    resolveCreatedBinding = resolve
  })
  let resolveChildWait!: () => void
  const childWait = new Promise<void>((resolve) => {
    resolveChildWait = resolve
  })
  let resolveChildRelease!: () => void
  const childRelease = new Promise<void>((resolve) => {
    resolveChildRelease = resolve
  })
  let resolveSchedulerWake!: () => void
  const schedulerWake = new Promise<void>((resolve) => {
    resolveSchedulerWake = resolve
  })
  let beforeHook: ((call: never) => Effect.Effect<void>) | undefined
  let afterHook: ((call: never) => Effect.Effect<void>) | undefined
  const capacity = {
    wakeSignature: () => "unchanged",
    admittedNativeExecutions: async () => [],
    nativeExecution: async (sessionID: string) => ({
      id: "native-admission",
      sessionID,
      createdAt: 0,
    }),
    isLazersNativeParent: async (sessionID: string) => sessionID === "lazers-parent",
    ensureNativeQueued: async (input: unknown) => {
      admitted.push(input)
      return "native-admission"
    },
    waitForNative: async () => {},
    bindNativeChildFromCreatedSession: async (input: unknown) => {
      createdBindings.push(input)
      resolveCreatedBinding()
      return "native-admission"
    },
    nativeRequest: async () => ({ id: "native-admission" }),
    bindNativeChild: async (requestID: string, sessionID: string) => {
      childBindings.push({ requestID, sessionID })
      return true
    },
    releaseNativeRequest: async () => {
      if (releasedChildren.length) return false
      releasedChildren.push("ses_child-helper")
      resolveChildRelease()
      return true
    },
  } as unknown as DelegatedAgentCapacity
  const store = {
    repository: {
      path: realpathSync(new URL("./roles.test.ts", import.meta.url)),
      projectDirectory: "/work",
    },
    atomic: (run: (db: never) => unknown) =>
      run({
        query: (sql: string) => ({
          get: (...params: string[]) =>
            sql.includes("runner_task_bindings WHERE session_id=?") &&
            params[0] === "scheduled-worker"
              ? { id: "attempt", task_id: "task", tool_count: 0, retry_count: 0 }
              : null,
        }),
      } as never),
  } as unknown as RunnerStore
  const ctx = {
    agent: {
      transform: (transform: (editor: unknown) => void) =>
        Effect.sync(() =>
          transform({
            get: () => undefined,
            update: () => {},
          }),
        ),
    },
    event: {
      subscribe: () => Stream.fromQueue(eventQueue),
    },
    session: {
      hook: () => Effect.void,
      get: () => Effect.succeed({ time: { busy: DateTime.makeUnsafe(1000) } }),
      wait: () => Effect.promise(() => childWait),
    },
    tool: {
      hook: (name: string, callback: (call: never) => Effect.Effect<void>) => {
        if (name === "execute.before") beforeHook = callback
        if (name === "execute.after") afterHook = callback
        return Effect.void
      },
    },
  } as unknown as Plugin.Context

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* registerWorker(ctx, store, undefined, capacity, () => {
          schedulerWakes++
          resolveSchedulerWake()
        })
        yield* beforeHook!({
          sessionID: "external-parent",
          agent: Agent.ID.make("research"),
          tool: "subagent",
          id: "external-call",
          input: { agent: "research", description: "external helper" },
        } as never)
        expect(admitted).toHaveLength(0)

        // Scheduled workers never delegate: the call is refused and takes no admission.
        const denied = yield* Effect.flip(
          beforeHook!({
            sessionID: "scheduled-worker",
            agent: Agent.ID.make("implementor"),
            tool: "subagent",
            id: "worker-call",
            input: { agent: "research", description: "worker helper" },
          } as never),
        )
        expect(String((denied as { message?: string }).message)).toContain(
          "Only the LAZERS runtime may dispatch agents",
        )
        // The coordinating Architect's direct helper runs exempt, even on a LAZERS parent.
        yield* beforeHook!({
          sessionID: "lazers-parent",
          agent: Agent.ID.make("architect"),
          tool: "subagent",
          id: "architect-call",
          input: { agent: "research", description: "architect helper" },
        } as never)
        expect(admitted).toHaveLength(0)

        yield* beforeHook!({
          sessionID: "lazers-parent",
          agent: Agent.ID.make("build"),
          tool: "subagent",
          id: "native-call",
          input: { agent: "research", description: "background helper", background: true },
        } as never)
        expect(admitted).toEqual([
          {
            parentSessionID: "lazers-parent",
            toolCallID: "native-call",
            agent: "research",
            description: "background helper",
          },
        ])

        yield* Queue.offer(eventQueue, {
          type: "session.created",
          data: {
            sessionID: "ses_child-helper",
            parentID: "lazers-parent",
            agent: "research",
            title: "background helper",
          },
        })
        yield* Effect.promise(() => createdBinding)
        expect(createdBindings).toEqual([
          {
            sessionID: "ses_child-helper",
            parentSessionID: "lazers-parent",
            agent: "research",
            description: "background helper",
          },
        ])

        yield* afterHook!({
          sessionID: "lazers-parent",
          agent: Agent.ID.make("build"),
          tool: "subagent",
          id: "native-call",
          input: { agent: "research", description: "background helper", background: true },
          status: "error",
          error: { message: "Subagent failed (sessionID: ses_child-helper): helper failed" },
        } as never)
        expect(childBindings).toEqual([
          { requestID: "native-admission", sessionID: "ses_child-helper" },
        ])
        yield* Queue.offer(eventQueue, {
          type: "session.execution.interrupted",
          data: { sessionID: "ses_child-helper" },
        })
        resolveChildWait()
        yield* Effect.promise(() => childRelease)
        yield* Effect.promise(() => schedulerWake)
        expect(releasedChildren).toEqual(["ses_child-helper"])
        expect(schedulerWakes).toBe(1)
        yield* beforeHook!({
          sessionID: "fresh-architect-with-no-plan",
          agent: Agent.ID.make("architect"),
          tool: "subagent",
          id: "fresh-call",
          input: { agent: "research", description: "pre-plan research" },
        } as never)
        expect(admitted).toHaveLength(1)
      }),
    ),
  )
})

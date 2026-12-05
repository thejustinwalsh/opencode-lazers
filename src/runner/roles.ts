import { completionContracts, completionRole } from "./task-completion.ts"
import { registerNamedAgent } from "../agents/register-named.ts"
import { currentAgentID } from "../agents/names.ts"
import { timedHooks } from "../diagnostics/stall-probe.ts"
import { Model } from "@opencode/schema/model"
import { Schema } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import type { AgentEditor } from "@opencode/plugin/effect/agent"
import { Agent } from "@opencode/schema/agent"
import { Tool } from "@opencode/schema/tool"
import { Effect, Predicate } from "effect"
import { PACKAGED_AGENT_INSTRUCTIONS } from "../agents/packaged-instructions.ts"
import { composePackagedAgentSystem } from "../agents/system-composition.ts"
import type { RunnerStore } from "./store.ts"
import { applyAgentRoute } from "../models/agent-route-apply.ts"
import type { AgentRouteReader } from "../models/agent-route-apply.ts"
import { stubSuperseded } from "./context-stubs.ts"
import { stubRepeatedTaskContext } from "./worker-context.ts"
import type { ContextMessage } from "./context-stubs.ts"
import { StubHorizons } from "./context-horizon.ts"
import type { DelegatedAgentCapacity } from "./delegated-agent-capacity.ts"
import { nativeChildLifecycle } from "./delegated-native-lifecycle.ts"
import { delegatedCapacityEvents } from "./capacity/events.ts"
import { matchesAttemptWorkerAgent } from "./worker-agent.ts"

/** The Auditor's model when native OpenCode configuration pins none. */
export const AUDITOR_DEFAULT_MODEL = {
  providerID: "opencode-go",
  id: "muse-spark-1.3-contributor",
} as const

export const delegationTool = (tool: string) =>
  /(?:^|[._/])subagent(?:$|[._/])/.test(tool) ||
  ["lz-research", "lz-submit-plan", "lz-plan-command", "lz-submit-task", "lz-plan-task"].includes(
    tool,
  )

function delegatesIntegrationReview(call: WorkerToolCall) {
  if (call.tool !== "lz-integration-review") return false
  if (!Predicate.isObject(call.input)) return true
  return ["stage", "start", "resume"].includes(call.input.action as string)
}

function knownPreChildFailure(message: string) {
  return (
    message.startsWith("Unknown agent:") ||
    message.startsWith("Invalid model ") ||
    message.startsWith("Model ") ||
    message.startsWith("Variant ") ||
    /^Agent .+ cannot run as a subagent$/.test(message) ||
    message.startsWith("Subagent depth limit reached") ||
    message.startsWith("Subagent denied:") ||
    message.startsWith("Parent session not found:") ||
    message.startsWith("Subagent session not found:")
  )
}

function nativeChildIDFromError(message: string) {
  return (
    message.match(/sessionID:\s*([^\s)]+)/)?.[1] ??
    message.match(/Failed to prompt subagent:\s*([^\s)]+)/)?.[1]
  )
}

type NativeToolResult = {
  tool: string
  sessionID: string
  id: string
  input: unknown
} & (
  | { status: "completed"; result: { metadata?: unknown } }
  | { status: "error"; error: { message: string } }
)

type NativeSubagentInput = {
  agent: string
  description: string
  sessionID?: string
}

type WorkerToolCall = {
  agent: unknown
  id: string
  input: unknown
  sessionID: string
  tool: string
}

type OwnedAttempt = {
  id: string
  task_id: string
  tool_count: number
  retry_count: number
  policy: string
}

type AttemptLookup = (sessionID: string) => OwnedAttempt | null | undefined

function isArchitectAgent(agent: unknown) {
  return (
    typeof agent === "string" && ["architect", "lazers-architect"].includes(agent.toLowerCase())
  )
}

function isNativeSubagentTool(tool: string) {
  return /(?:^|[._/])subagent(?:$|[._/])/.test(tool)
}

function nativeSubagentInput(call: WorkerToolCall): NativeSubagentInput | undefined {
  if (!isNativeSubagentTool(call.tool) || !Predicate.isObject(call.input)) return undefined
  const { agent, description, sessionID } = call.input
  if (typeof agent !== "string" || isArchitectAgent(agent) || typeof description !== "string")
    return undefined
  return {
    agent,
    description,
    ...(typeof sessionID === "string" ? { sessionID } : {}),
  }
}

function nativeAdmissionError(error: unknown) {
  return new Tool.Error({ message: error instanceof Error ? error.message : String(error) })
}

function admitNativeChild(
  call: WorkerToolCall,
  capacity: DelegatedAgentCapacity,
  input: NativeSubagentInput,
  requireManagedParent = false,
) {
  return Effect.tryPromise({
    try: async (signal) => {
      if (
        requireManagedParent &&
        (isArchitectAgent(call.agent) || !(await capacity.isLazersNativeParent(call.sessionID)))
      )
        return
      const requestID = await capacity.ensureNativeQueued({
        parentSessionID: call.sessionID,
        toolCallID: call.id,
        agent: input.agent,
        description: input.description,
        ...(input.sessionID ? { existingSessionID: input.sessionID } : {}),
      })
      await capacity.waitForNative(requestID, signal)
    },
    catch: nativeAdmissionError,
  })
}

function unownedWorkerToolBefore(
  call: WorkerToolCall,
  store: RunnerStore,
  capacity: DelegatedAgentCapacity | undefined,
) {
  if (
    typeof call.agent === "string" &&
    ["implementor", "verifier"].includes(currentAgentID(call.agent))
  )
    return Effect.fail(
      new Tool.Error({ message: "This worker requires an admitted runtime assignment" }),
    )
  if (
    call.agent === "auditor" &&
    !store.repository.read((db) =>
      db
        .query(
          "SELECT 1 FROM runner_integration_reviews WHERE session_id=? AND (state='running' OR (state='reported' AND EXISTS (SELECT 1 FROM runner_task_phases p WHERE p.operation_id=runner_integration_reviews.id AND p.session_id=runner_integration_reviews.session_id AND p.phase='settling'))) LIMIT 1",
        )
        .get(call.sessionID),
    )
  )
    return Effect.fail(
      new Tool.Error({ message: "Auditor requires a runtime-assigned task or integration review" }),
    )
  if (!capacity) return Effect.void
  const input = nativeSubagentInput(call)
  return input ? admitNativeChild(call, capacity, input, true) : Effect.void
}

function ownedWorkerToolBefore(call: WorkerToolCall, store: RunnerStore, owned: OwnedAttempt) {
  if (!delegationTool(call.tool) && !delegatesIntegrationReview(call)) {
    store.atomic((db) =>
      db.query("UPDATE runner_attempts SET tool_count=tool_count+1 WHERE id=?").run(owned.id),
    )
    return Effect.void
  }
  // An Architect working a task itself keeps its exempt direct helpers; scheduled workers never delegate.
  if (isNativeSubagentTool(call.tool) && isArchitectAgent(call.agent)) return Effect.void
  return Effect.fail(new Tool.Error({ message: "Only the LAZERS runtime may dispatch agents" }))
}

function workerToolBefore(
  call: WorkerToolCall,
  store: RunnerStore,
  capacity: DelegatedAgentCapacity | undefined,
  attempt: AttemptLookup,
) {
  return Effect.suspend(() => {
    if (
      isNativeSubagentTool(call.tool) &&
      Predicate.isObject(call.input) &&
      typeof call.input.agent === "string" &&
      Object.hasOwn(packagedWorkers, currentAgentID(call.input.agent))
    )
      return Effect.fail(
        new Tool.Error({ message: "Request these workers through the task runtime" }),
      )
    const owned = attempt(call.sessionID)
    return owned
      ? ownedWorkerToolBefore(call, store, owned)
      : unownedWorkerToolBefore(call, store, capacity)
  })
}

/** A scheduler pass rewrites unchanged rows; only a changed signature can admit queued work. */
function wakeOnCapacityChange(
  path: string,
  capacity: DelegatedAgentCapacity,
  wakeScheduler: () => void,
) {
  let signature = capacity.wakeSignature()
  return delegatedCapacityEvents.subscribe(path, () => {
    const next = capacity.wakeSignature()
    if (next === undefined || next === signature) return
    signature = next
    wakeScheduler()
  })
}

function unboundNativeToolCompleted(call: NativeToolResult, message: string) {
  return call.status === "completed"
    ? Predicate.isObject(call.input) && call.input.background !== true
    : knownPreChildFailure(message)
}

function nativeToolCompletion(call: NativeToolResult) {
  const input = Predicate.isObject(call.input) ? call.input : undefined
  if (
    !/(?:^|[._/])subagent(?:$|[._/])/.test(call.tool) ||
    typeof input?.agent !== "string" ||
    ["architect", "lazers-architect"].includes(input.agent.toLowerCase())
  )
    return undefined
  const metadata =
    call.status === "completed" && Predicate.isObject(call.result.metadata)
      ? call.result.metadata
      : undefined
  const message = call.status === "error" ? call.error.message : ""
  return {
    childID:
      (typeof metadata?.sessionID === "string" ? metadata.sessionID : undefined) ??
      (typeof input.sessionID === "string" ? input.sessionID : undefined) ??
      nativeChildIDFromError(message),
    childCompleted: call.status === "completed" && metadata?.status === "completed",
    childNeverStarted: call.status === "error" && message.startsWith("Failed to prompt subagent:"),
    unboundCompleted: unboundNativeToolCompleted(call, message),
  }
}

function nativeChildStillLive(completion: NonNullable<ReturnType<typeof nativeToolCompletion>>) {
  if (completion.childID) return !completion.childCompleted && !completion.childNeverStarted
  return !completion.unboundCompleted && !completion.childNeverStarted
}

function settleNativeTool(
  call: NativeToolResult,
  capacity: DelegatedAgentCapacity,
  nativeChildren: { watch: (id: string) => Effect.Effect<unknown> } | undefined,
  wakeScheduler?: () => void,
) {
  return Effect.gen(function* () {
    const completion = nativeToolCompletion(call)
    if (!completion) return
    const request = yield* Effect.promise(() => capacity.nativeRequest(call.sessionID, call.id))
    if (!request) return
    if (completion.childID) {
      yield* Effect.promise(() => capacity.bindNativeChild(request.id, completion.childID!))
    }
    if (nativeChildStillLive(completion)) {
      if (completion.childID && nativeChildren) yield* nativeChildren.watch(completion.childID)
      return
    }
    const released = yield* Effect.promise(() =>
      capacity.releaseNativeRequest(request.id, request.request_key),
    )
    if (released) wakeScheduler?.()
  }).pipe(
    // Admission bookkeeping must not change a native tool's result.
    Effect.catch(() => Effect.void),
  )
}

/**
 * The Implementor, Auditor and Verifier agents. Model precedence per agent: the LAZERS route (this
 * project's, else the shared one), then the native OpenCode configuration, then (Auditor only)
 * the plugin default. An Implementor attempt's persona route still wins at dispatch.
 */
/**
 * One agent's model. A LAZERS route (this project's, else the shared one) wins; otherwise the
 * native OpenCode configuration already on the agent stands; the Auditor alone has a plugin
 * default beneath that. Exported for tests.
 */
export function applyWorkerModel(
  id: string,
  agent: { model?: unknown },
  routes?: AgentRouteReader,
) {
  const set = routes?.(id)
  if (set) applyAgentRoute(agent, set.route)
  else if (id === "auditor")
    agent.model ??= Schema.decodeUnknownSync(Model.Ref)(AUDITOR_DEFAULT_MODEL)
}

const packagedWorkers = {
  implementor: ["Implementor", "Runtime-managed task implementation"],
  auditor: ["Auditor", "Adversarial code review, repairs and simplification; Architect integrates"],
  verifier: [
    "Verifier",
    "Exercise the assigned behavior in the running product and report observations",
  ],
} as const

function registerPackagedWorker(
  editor: AgentEditor,
  id: keyof typeof packagedWorkers,
  routes?: AgentRouteReader,
) {
  registerNamedAgent(editor, id, (agent) => {
    const [name, description] = packagedWorkers[id]
    agent.name = Agent.Name.make(name)
    agent.description = description
    agent.mode = "subagent"
    agent.hidden = true
    agent.system = composePackagedAgentSystem(id, PACKAGED_AGENT_INSTRUCTIONS[id], agent.system)
    applyWorkerModel(id, agent, routes)
    const permissions: typeof agent.permissions = [
      ...Agent.Info.default(Agent.ID.make(id)).permissions,
      ...agent.permissions,
      ...Object.keys(completionContracts)
        .filter((tool) => tool !== completionRole(id).tool)
        .map((action) => ({ action, resource: "*", effect: "deny" as const })),
      { action: completionRole(id).tool, resource: "*", effect: "allow" },
      ...(id === "auditor"
        ? [{ action: "lz-report-integration-review", resource: "*", effect: "allow" as const }]
        : []),
      { action: "subagent", resource: "*", effect: "deny" },
      { action: "lz-research", resource: "*", effect: "deny" },
      { action: "lz-submit-plan", resource: "*", effect: "deny" },
      { action: "lz-plan-command", resource: "*", effect: "deny" },
      { action: "lz-submit-task", resource: "*", effect: "deny" },
      { action: "lz-fallow-config-set", resource: "*", effect: "deny" },
      { action: "lz-project-profile", resource: "*", effect: "deny" },
      { action: "lz-plan-draft", resource: "*", effect: "deny" },
      { action: "lz-plan-review", resource: "*", effect: "deny" },
      { action: "lz-plan-resolve", resource: "*", effect: "deny" },
      { action: "lz-plan-task", resource: "*", effect: "deny" },
      { action: "lz-stack", resource: "*", effect: "deny" },
    ]
    agent.permissions = permissions.filter(
      (rule, index) =>
        !permissions
          .slice(index + 1)
          .some(
            (later) =>
              later.action === rule.action &&
              later.resource === rule.resource &&
              later.effect === rule.effect,
          ),
    )
    delete agent.steps
    // Preserve native request settings, model/effort and ordinary tools.
  })
}

export function registerWorker(
  ctx: Plugin.Context,
  store: RunnerStore,
  routes?: AgentRouteReader,
  capacity?: DelegatedAgentCapacity,
  wakeScheduler?: () => void,
  checkIdleSubmission?: (sessionID: string) => Promise<boolean | void>,
) {
  return Effect.gen(function* () {
    yield* ctx.agent.transform((editor) => {
      registerPackagedWorker(editor, "implementor", routes)
      registerPackagedWorker(editor, "auditor", routes)
      registerPackagedWorker(editor, "verifier", routes)
    })
    const attempt: AttemptLookup = (sessionID: string) =>
      store.atomic((db) =>
        db
          .query<OwnedAttempt, [string]>(
            "SELECT id,task_id,tool_count,retry_count,policy FROM runner_task_bindings WHERE session_id=? AND state IN ('preparing','running','verifying')",
          )
          .get(sessionID),
      )
    const nativeChildren = capacity
      ? yield* nativeChildLifecycle(ctx, capacity, wakeScheduler)
      : undefined
    if (capacity && wakeScheduler)
      yield* Effect.acquireRelease(
        Effect.sync(() => wakeOnCapacityChange(store.repository.path, capacity, wakeScheduler)),
        (unsubscribe) => Effect.sync(unsubscribe),
      )
    if (capacity)
      yield* timedHooks(ctx.session, "session").hook("model.request", (context) =>
        context.kind === "primary" && attempt(context.sessionID)
          ? Effect.promise((signal) => capacity.waitForRunnerSession(context.sessionID, signal))
          : Effect.void,
      )
    yield* timedHooks(ctx.session, "session").hook("context", (context) =>
      Effect.sync(() => {
        const owned = attempt(context.sessionID)
        if (!owned) return
        for (const tool of Object.keys(context.tools))
          if (delegationTool(tool)) delete context.tools[tool]
        if (!context.messages || !matchesAttemptWorkerAgent(context.agent, owned.policy)) return
        const projected = stubRepeatedTaskContext(context.messages as readonly ContextMessage[])
        if (projected.stubbed)
          context.messages.splice(0, context.messages.length, ...(projected.messages as never[]))
      }),
    )
    yield* timedHooks(ctx.tool, "tool").hook("execute.before", (call) =>
      workerToolBefore(call, store, capacity, attempt),
    )
    if (capacity)
      yield* timedHooks(ctx.tool, "tool").hook("execute.after", (call) =>
        settleNativeTool(call, capacity, nativeChildren, wakeScheduler),
      )
    if (capacity || wakeScheduler)
      yield* timedHooks(ctx.session, "session").hook("experimental.idle", (idle) =>
        Effect.promise(async () => {
          try {
            const owned = attempt(idle.sessionID)
            if (owned && !idle.background.some((work) => work.sessionID === idle.sessionID)) {
              await capacity?.releaseRunnerSlot(owned.id, idle.sessionID)
              try {
                if (idle.background.length === 0) await checkIdleSubmission?.(idle.sessionID)
              } finally {
                wakeScheduler?.()
              }
            } else if (
              !owned &&
              !idle.background.length &&
              (await checkIdleSubmission?.(idle.sessionID))
            )
              wakeScheduler?.()
            for (const background of idle.background) {
              if (background.kind !== "subagent") continue
              const request = await capacity?.nativeRequestForChild(
                background.sessionID,
                background.agent,
                background.description,
              )
              if (!request || !capacity) continue
              await capacity.bindNativeChild(request.id, background.childSessionID)
            }
            if (nativeChildren) await Effect.runPromise(nativeChildren.watch(idle.sessionID))
          } catch {
            // An idle notification may outlive a removed native helper session.
          }
        }),
      )
    yield* timedHooks(ctx.session, "session").hook("retry", (retry) =>
      Effect.sync(() => {
        const owned = attempt(retry.sessionID)
        if (!owned) return
        store.atomic((db) =>
          db.query("UPDATE runner_attempts SET retry_count=retry_count+1 WHERE id=?").run(owned.id),
        )
      }),
    )
  })
}

/**
 * The Architect's requests carry superseded notices and obsolete reads as one-line stubs, in the
 * request only: storage and the transcript are untouched. See `context-stubs.ts` for the rules and
 * `context-horizon.ts` for when they may change. Never throws: a failure leaves the messages as
 * they were and is logged once, because a throw here would fail the Architect's step and the
 * `context` hooks of other plugins.
 */
export function registerArchitectContextStubs(
  ctx: Pick<Plugin.Context, "session">,
  options: {
    cacheWindowMs?: number
    /** `"results"` stubs notices and tool results; `"all"` also rewrites submission inputs. */
    mode?: "results" | "all"
    horizons?: StubHorizons
    log?: (message: string, fields: Record<string, unknown>) => void
  } = {},
) {
  const horizons = options.horizons ?? new StubHorizons(options.cacheWindowMs)
  const log =
    options.log ??
    ((message: string, fields: Record<string, unknown>) =>
      void Effect.runFork(Effect.logWarning(message, fields)))
  let logged = false
  return timedHooks(ctx.session, "session").hook("context", (context) =>
    Effect.sync(() => {
      if (String(context.agent) !== "architect") return
      try {
        const { horizon } = horizons.horizonFor(
          context.sessionID,
          context.messages as readonly ContextMessage[],
        )
        const stubbed = stubSuperseded(context.messages as readonly ContextMessage[], {
          horizon,
          inputs: options.mode === "all",
        })
        if (stubbed.stubbed > 0)
          context.messages.splice(0, context.messages.length, ...(stubbed.messages as never[]))
      } catch (error) {
        if (logged) return
        logged = true
        log("LAZERS context stubs failed; the request is sent unchanged", {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }),
  )
}

/**
 * The `architectContextStubs` plugin option: `"off"` (default), `"results"` or `"all"`. Off by
 * default: the hook cannot see cache state, so advancing the stub horizon on a guessed-cold cache
 * turns a possible cache hit into a certain miss of everything after the first stub.
 */
export type ContextStubsMode = "off" | "results" | "all"

export function architectContextStubsMode(value: unknown): ContextStubsMode {
  if (value === undefined) return "off"
  if (value === "off" || value === "results" || value === "all") return value
  throw new Error('architectContextStubs must be "off", "results" or "all"')
}

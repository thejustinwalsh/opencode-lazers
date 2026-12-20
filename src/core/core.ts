import * as Session from "@opencode/schema/session"
import { QuestionAttention } from "../runner/question-attention.ts"
import { prepareSkillHandoff } from "../gambits/skills/handoff.ts"
import { configuredSkillJudge } from "../gambits/skills/selection.ts"
import { configuredDecisions } from "../planning/decision/configured.ts"
import { GambitStore } from "../gambits/store.ts"
import { roleFailureLimit } from "../runner/role-completion.ts"
import { acquireScheduleOwner } from "../tasks/schedule/owner.ts"
import { taskEventsProjection } from "../events/task-events-refresh.ts"
import { startProjection } from "../projections/owner.ts"
import { nativeCallDisplayProjection } from "../progress/native-call-display.ts"
import { attemptAgentProjection } from "../trajectory/attempt-agent-projection.ts"
import { ensureModelCandidatesSchema } from "../models/candidate-store.ts"
import { ensureModelAssignmentViewSchema } from "../models/assignment-view.ts"
import { mirrorSchedulerStatus } from "../runner/scheduler-status.ts"
import { startHostSessionFold } from "../host-sessions/fold.ts"
import { startTaskEffortFold } from "../trajectory/effort-store.ts"
import { startTranscriptMetaFold } from "../transcript-meta/fold.ts"
import { workerTaskEffort } from "../trajectory/effort-worker-client.ts"
import { bindHostRuntime } from "../streams/host-source.ts"
import type { TrajectoryHostRuntime } from "../streams/sources/trajectory-host.ts"
import { CodeReviewResolver } from "../code-review/comparisons/resolver.ts"
import { reviewFindingsReader } from "../code-review/findings/read.ts"
import type { FindingsHostRuntime } from "../code-review/findings/stream.ts"
import { nativeHostSessionSource } from "../host-sessions/native.ts"
import {
  ensureProjectOverviewSchema,
  projectOverviewProjection,
  projectsDefaultsOf,
  setProjectOverviewDefaults,
} from "../projects/overview-store.ts"
import { acquirePresence } from "../projects/presence.ts"
import { realpathSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { Effect } from "effect"
import { parseFallowThreads } from "../audit/fallow-threads.ts"
import { acquireFallowAnalyzer, setFallowThreads } from "../audit/wasm-analyzer.ts"
import { section, sectionAsync } from "../diagnostics/stall-probe.ts"
import type { Plugin } from "@opencode/plugin/effect"
import { UsageCache } from "../budget/server.ts"
import { ProjectIndex } from "../context/index.ts"
import { nativeContextPermission } from "../context/tools.ts"
import { configuredAccess, createPriceSourceSettingsStore } from "../models/server.ts"
import { marketObservationBasis, readDecisionPriceState } from "../models/price-state.ts"
import { projectKeyFor, registerProject } from "../project-key.ts"
import { globalSettings, spendCeilingFor } from "../projects/settings.ts"
import { startProgressDisplayBackfill } from "../progress/display-backfill.ts"
import { ProgressRecorder } from "../progress/recorder.ts"
import { nativeHost } from "../runner/native.ts"
import { WorkerAgentWorktreeSetup } from "../runner/agents/worktree-setup.ts"
import { TaskRuntime } from "../runner/runtime.ts"
import { githubPublicationHost } from "../runner/publication/production.ts"
import { githubPrDeliveryHost } from "../runner/pr-delivery/host.ts"
import { appendStack, linkStack, observeStack } from "../runner/stack-watch/host.ts"
import {
  PROJECT_RECONCILIATION_INTERVAL_MS,
  schedulerProjectKey,
  sharedScheduler,
} from "../runner/scheduler-coordinator.ts"
import { RunnerStore } from "../runner/store.ts"
import { RetentionService } from "../retention/service.ts"
import { verificationTimeoutDefaults } from "../runner/verification-timeout.ts"
import { TaskRepository, taskDatabasePath } from "../storage.ts"
import { ManagedUsageStore } from "../managed-usage/store.ts"
import { agentRouteReader } from "../models/agent-route-apply.ts"
import { GambitService } from "../gambits/service.ts"
import { prepareRepairGambits } from "../gambits/delivery/repair.ts"
import { createGambitHost } from "../gambits/host.ts"
import type { CapabilityHub } from "./capabilities.ts"
import { moduleGeneration } from "./generation.ts"
import { LruMap, SESSION_MEMO_ENTRIES } from "./process-shared.ts"
import { acquireCore } from "./registry.ts"
import type { CoreHandle } from "./registry.ts"
import { XStateInspectorManager } from "../runner/xstate-inspector-manager.ts"

/** Construction counters, process-wide. Tests compare adapters against core constructions. */
const countersKey = Symbol.for("lazers.core.counters.v1")
const counterHost = globalThis as typeof globalThis & {
  [countersKey]?: Record<string, number>
}
export const coreConstructions: Record<string, number> = (counterHost[countersKey] ??= {})
const built = (name: string) => {
  coreConstructions[name] = (coreConstructions[name] ?? 0) + 1
}

export type LazersCore = {
  readonly inspector: XStateInspectorManager
  readonly workerAgentSetup: WorkerAgentWorktreeSetup
  readonly repository: TaskRepository
  readonly runnerStore: RunnerStore
  readonly progress: ProgressRecorder
  readonly runtime: TaskRuntime
  readonly questionAttention: QuestionAttention
  readonly host: ReturnType<typeof nativeHost>
  readonly managedUsageStore: ManagedUsageStore
  readonly gambits: GambitService
  readonly usageCache: UsageCache
  readonly retention: RetentionService
  readonly verificationDefaults: ReturnType<typeof verificationTimeoutDefaults>
  /** Scheduler tick wake-up for this project (exactly one participant). */
  wake(): void
  /** Workspace index for one checkout; built lazily and shared by every location using it. */
  indexFor(directory: string): ProjectIndex
  /** The agent of each prompted session: one memo per project, shared by every plugin copy. */
  readonly sessionAgents: LruMap<string, string>
}

export type LazersCoreInfo = {
  dataDirectory?: string
  projectID: string
  projectDirectory: string
  directory: string
  options: Plugin.Context["options"]
  /** Loaded-code stamp; defaults to this module graph's generation. Tests inject one. */
  generation?: string
}

function canonical(path: string) {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/** Code generation + database realpath + canonical project root + OpenCode project id. */
export function coreKey(
  info: Pick<LazersCoreInfo, "dataDirectory" | "projectID" | "projectDirectory" | "generation">,
) {
  return JSON.stringify([
    "core",
    info.generation ?? moduleGeneration(),
    canonical(taskDatabasePath(info.dataDirectory)),
    canonical(info.projectDirectory),
    info.projectID,
  ])
}

export type LazersCoreHandle = CoreHandle<LazersCore, Plugin.Context>

export function acquireLazersCore(ctx: Plugin.Context, info: LazersCoreInfo): LazersCoreHandle {
  return acquireCore<LazersCore, Plugin.Context>({
    key: coreKey(info),
    projectDirectory: info.projectDirectory,
    databasePath: taskDatabasePath(info.dataDirectory),
    directory: info.directory,
    ctx,
    create: (hub) => section("core:create", () => createLazersCore(hub, info)),
  })
}

export function createLazersCore(hub: CapabilityHub<Plugin.Context>, info: LazersCoreInfo) {
  const host = hub.context
  const projectID = info.projectID
  const dataDirectory = info.dataDirectory
  const verificationDefaults = verificationTimeoutDefaults({
    inactivityTimeoutMs: info.options.verificationInactivityTimeoutMs,
    hardTimeoutMs: info.options.verificationHardTimeoutMs,
  })
  const repository = new TaskRepository(taskDatabasePath(dataDirectory), info.projectDirectory)
  const inspector = new XStateInspectorManager({
    databasePath: repository.path,
    projectDirectory: repository.projectDirectory,
    enabled: globalSettings(repository).developerMode,
    generation: info.generation ?? moduleGeneration(),
  })
  const delegatedAgentProjectKey = projectKeyFor(info.projectDirectory).then(
    (identity) => identity.key,
  )
  built("repository")
  const indexes = new Map<string, ProjectIndex>()
  const indexFor = (directory: string) => {
    const root = canonical(directory)
    let index = indexes.get(root)
    if (!index) {
      const created = section(
        "ProjectIndex:construct",
        () =>
          new ProjectIndex(
            directory,
            join(dirname(repository.path), "context"),
            repository,
            nativeContextPermission(hub.contextAt(root)),
          ),
      )
      index = created
      built("projectIndex")
      indexes.set(root, index)
    }
    return index
  }
  try {
    // The canonical project index fails setup early; worktree indexes are built lazily.
    indexFor(info.projectDirectory)
  } catch (error) {
    repository.close()
    throw error
  }
  const runnerStore = new RunnerStore(repository)
  built("runnerStore")
  // Backfills the Tasks projection of this project, then drains what stale copies queued and
  // retries parked refreshes; idle it holds a table subscription and no timer.
  // One owner per database per process serves every project core that loads it.
  const scheduleLease = acquireScheduleOwner(repository.path, info.projectDirectory)
  // Backfills `task_events` (database-wide, paced like the display backfill) and drains what other
  // connections queued; idle it holds a table subscription and no timer.
  const taskEventsLease = startProjection(
    repository.path,
    info.projectDirectory,
    taskEventsProjection,
    {
      onError: (error) =>
        void Effect.runPromise(
          Effect.logWarning("LAZERS task events projection failed", { error: String(error) }),
        ),
    },
  )
  // Display rows for tool calls recorded before their table; triggers keep new ones current.
  const nativeCallLease = startProjection(
    repository.path,
    info.projectDirectory,
    nativeCallDisplayProjection,
    {
      onError: (error) =>
        void Effect.runPromise(
          Effect.logWarning("LAZERS native call display backfill failed", {
            error: String(error),
          }),
        ),
    },
  )
  const attemptAgentLease = startProjection(
    repository.path,
    info.projectDirectory,
    attemptAgentProjection,
    {
      onError: (error) =>
        void Effect.runPromise(
          Effect.logWarning("LAZERS attempt agent projection failed", {
            error: String(error),
          }),
        ),
    },
  )
  // The comparison candidates' tables and triggers; the Models server's decision worker builds them.
  ensureModelCandidatesSchema(repository)
  // The Models assignments' layer rows, kept by triggers on `model_mappings`.
  ensureModelAssignmentViewSchema(repository)
  // The Projects section's rows: kept by triggers in each writer's transaction; this start
  // resolves settings with this service's plugin-option defaults and marks the project loaded.
  ensureProjectOverviewSchema(repository)
  const overviewLease = startProjection(
    repository.path,
    info.projectDirectory,
    projectOverviewProjection,
    {
      onError: (error) =>
        void Effect.runPromise(
          Effect.logWarning("LAZERS project overview failed", { error: String(error) }),
        ),
    },
  )
  setProjectOverviewDefaults(repository, projectsDefaultsOf(info.options))
  const presence = acquirePresence(repository, info.projectDirectory)
  const managedUsageStore = new ManagedUsageStore(repository)
  // Non-blocking: aliases hydrate synchronously, git resolution runs in the background.
  void sectionAsync("registerProject", () =>
    registerProject(repository, {
      directory: info.projectDirectory,
      opencodeProjectID: projectID,
    }),
  ).catch((error) =>
    Effect.runPromise(
      Effect.logWarning("LAZERS project key registration failed", { error: String(error) }),
    ),
  )
  const progress = new ProgressRecorder(runnerStore, projectID)
  built("progress")
  const workerAgentSetup = new WorkerAgentWorktreeSetup()
  const nativeRunnerHost = nativeHost(host, repository, undefined, workerAgentSetup)
  const questionContext = () => hub.contextAt(info.projectDirectory)
  const questionAttention = new QuestionAttention(repository, {
    pending: async (sessionID, formID) => {
      const session = await nativeRunnerHost.session(sessionID)
      if (!session || session.archived || session.projectID !== projectID) return false
      const forms = await Effect.runPromise(
        questionContext().session.form.list({ sessionID: Session.ID.make(sessionID) }),
      )
      return forms.some((form) => form.id === formID)
    },
    send: (sessionID, id) =>
      Effect.runPromise(
        questionContext().experimental.push.send({
          id,
          sessionID: Session.ID.make(sessionID),
          title: "LAZERS is waiting for you",
          body: "An OpenCode question has been waiting for an hour.",
          attention: true,
        }),
      ),
    clear: (id) => Effect.runPromise(questionContext().experimental.push.clear([id])),
  })
  let scheduler: ReturnType<typeof sharedScheduler.register> | undefined
  setFallowThreads(parseFallowThreads(info.options.fallowThreads))
  const gambitStore = new GambitStore(repository)
  const runtime: TaskRuntime = new TaskRuntime(runnerStore, nativeRunnerHost, projectID, progress, {
    publicationHost: githubPublicationHost(repository),
    prDeliveryHost: githubPrDeliveryHost(),
    stackWatchHost: { observeStack, appendStack, linkStack },
    completionFailureLimit: (agentID) =>
      roleFailureLimit(info.options.completionFailureLimits, agentID),
    skillGuidance: async (attempt, scope) => {
      const task = repository.get(attempt.task_id)
      if (!task) return ""
      const ctx = hub.contextAt(attempt.workspace)
      const index = indexFor(attempt.workspace)
      const principal = {
        sessionID: attempt.session_id,
        agent: JSON.parse(attempt.policy).agent ?? "implementor",
        readFrom: attempt.workspace,
      }
      return prepareSkillHandoff({
        skillMap: gambitStore.skillMap(),
        root: attempt.workspace,
        scope,
        proposal: task.proposal,
        catalog: async (signal) =>
          (
            await Effect.runPromise(
              ctx.skill.list({ location: { directory: attempt.workspace } }),
              { signal },
            )
          ).data.map(({ id, name, description, autoinvoke }) => ({
            id,
            name,
            description,
            autoinvoke,
          })),
        read: (path, bytes, signal) => index.readPackageFile({ ...principal, signal }, path, bytes),
        hints: (member) => {
          const local = gambitStore.skillHints(attempt.workspace, member)
          return local.length || attempt.workspace === repository.projectDirectory
            ? local
            : gambitStore.skillHints(repository.projectDirectory, member)
        },
        judge: configuredSkillJudge(configuredDecisions(ctx, repository)),
      })
    },
    gambitRepairGuidance: (attempt, correction, evidence, signal) =>
      prepareRepairGambits(
        repository,
        indexFor(attempt.workspace),
        attempt,
        correction,
        evidence,
        signal,
      ),
    delegatedAgentProjectKey,
    architectCacheWindowMs: info.options.architectCacheWindowMs as number | undefined,
    fallowReview: info.options.fallowReview === "off" ? "off" : "on",
    // Read per evaluation: a value set in Settings wins over the plugin option.
    workerSpendCeilingTokens: () =>
      spendCeilingFor(
        repository,
        repository.projectDirectory,
        info.options.workerSpendCeilingTokens,
      ),
    // Deprecated alias of architectCacheWindowMs.
    architectIdleWindowMs: info.options.architectIdleWindowMs as number | undefined,
    verificationTimeoutDefaults: verificationDefaults,
    architectPromptHook: true,
    requestTick: () => (scheduler ? scheduler.runNow() : runtime.tick()),
    wakeScheduler: (delayMs) => scheduler?.request(delayMs),
  })
  built("runtime")
  const priceSourceSettings = createPriceSourceSettingsStore(host, repository.projectDirectory)
  const readPriceInputs = async (signal: AbortSignal) => {
    const [policy, openrouter] = await Promise.all([
      priceSourceSettings.read(signal),
      configuredAccess(host, "openrouter", signal),
    ])
    return { policy, openrouter }
  }
  const gambitRoutes = agentRouteReader(repository)
  const gambits = new GambitService({
    store: gambitStore,
    repository,
    completionFailureLimit: roleFailureLimit(
      info.options.completionFailureLimits,
      "gambit-builder",
    ),
    capacity: runtime.delegatedAgentCapacity,
    host: createGambitHost(host, nativeRunnerHost.messages, nativeRunnerHost),
    projectID,
    projectKey: delegatedAgentProjectKey,
    projectDirectory: repository.projectDirectory,
    indexFor,
    configuredRoute: async () => gambitRoutes("gambit-builder")?.route ?? null,
    readEconomicPrices: async (routes, signal) => {
      const state = readDecisionPriceState({
        path: repository.path,
        projectDirectory: repository.projectDirectory,
        inputs: await readPriceInputs(signal),
        routes,
        signal,
      })
      return {
        index: state.index,
        settings: state.settings,
        freshness: state.freshness,
        marketBasis: marketObservationBasis(state),
      }
    },
    wake: () => scheduler?.request(),
  })
  // Lazy, offline-safe backfill of stable change identity; never blocks startup.
  void runtime.stampIdentity(true)
  // Live session facts for the Radar and task activity: a fold of host reads, hinted by native
  // events and resynced by cursor on every subscription attach; idle it holds no timer.
  const hostSessions = startHostSessionFold(
    repository.path,
    info.projectDirectory,
    projectID,
    nativeHostSessionSource(host, nativeRunnerHost),
    {
      events: host,
      location: info.directory,
      onError: (error) =>
        void Effect.runPromise(
          Effect.logWarning("LAZERS host session fold failed", { error: String(error) }),
        ),
    },
  )
  // Worker transcripts' metadata (routes, times, counts; never text), folded by host cursor.
  const transcriptMeta = startTranscriptMetaFold(
    repository.path,
    info.projectDirectory,
    nativeRunnerHost.messages,
    {
      events: host,
      location: info.directory,
      onError: (error) =>
        void Effect.runPromise(
          Effect.logWarning("LAZERS transcript metadata fold failed", { error: String(error) }),
        ),
    },
  )
  // Each task's effort and market valuation, recomputed off the main thread (the effort worker)
  // when its facts or the prices change; only the price-source settings are read here.
  const effortCompute = workerTaskEffort({
    path: repository.path,
    projectDirectory: info.projectDirectory,
    projectID,
    readPriceInputs,
  })
  const taskEffort = startTaskEffortFold(
    repository.path,
    info.projectDirectory,
    effortCompute.compute,
    {
      onError: (error) =>
        void Effect.runPromise(
          Effect.logWarning("LAZERS task effort fold failed", { error: String(error) }),
        ),
    },
  )
  // The host access the Trajectory host sources (`trajectory.transcript`, `trajectory.effort`) read.
  const unbindHostRuntime = bindHostRuntime(repository.projectDirectory, {
    messages: nativeRunnerHost.messages,
    events: host,
    databasePath: repository.path,
    read: (run) => repository.read(run),
    effortDetail: effortCompute.detail,
    touchEffort: (taskID) => taskEffort.fold.touch(taskID),
    reviewFindings: reviewFindingsReader(
      new CodeReviewResolver(repository, runnerStore, projectID),
    ),
  } satisfies TrajectoryHostRuntime & FindingsHostRuntime)
  const usageCache = new UsageCache()

  const retention = new RetentionService({ repository, host: nativeRunnerHost })
  built("retention")
  // Display rows for progress older than their table: small transactions, longer at a quiet point.
  const displayBackfill = startProgressDisplayBackfill(repository, {
    onError: (error) =>
      void Effect.runPromise(
        Effect.logWarning("LAZERS progress display backfill failed", { error: String(error) }),
      ),
  })
  scheduler = sharedScheduler.register(
    schedulerProjectKey(repository.path, repository.projectDirectory, projectID),
    {
      intervalMs: PROJECT_RECONCILIATION_INTERVAL_MS,
      run: async () => {
        await runtime.tick()
        await questionAttention.tick()
        void gambits.tick().catch((error) =>
          Effect.runPromise(
            Effect.logWarning("LAZERS Gambit Builder coordinator failed", {
              error: String(error),
            }),
          ),
        )
        // At a quiet point only; one bounded slice, never awaited by the tick.
        void retention
          .autoTick()
          .catch((error) =>
            Effect.runPromise(
              Effect.logWarning("LAZERS automatic retention failed", { error: String(error) }),
            ),
          )
      },
      onError: (error) =>
        Effect.runPromise(
          Effect.logError("LAZERS scheduler reconciliation failed", { error: String(error) }),
        ),
    },
  )
  built("schedulerParticipant")
  // The Radar reads the scheduler's status for this project from its row.
  const schedulerStatus = mirrorSchedulerStatus(
    sharedScheduler,
    schedulerProjectKey(repository.path, repository.projectDirectory, projectID),
    repository,
    {
      onError: (error) =>
        void Effect.runPromise(
          Effect.logWarning("LAZERS scheduler status write failed", { error: String(error) }),
        ),
    },
  )
  // Joining a live group must not wait an interval: the next drain turn picks up handoff work.
  scheduler.request()
  const registration = scheduler

  const core: LazersCore = {
    inspector,
    workerAgentSetup,
    repository,
    runnerStore,
    progress,
    runtime,
    questionAttention,
    host: nativeRunnerHost,
    managedUsageStore,
    gambits,
    usageCache,
    retention,
    verificationDefaults,
    wake: () => scheduler?.request(),
    indexFor,
    sessionAgents: new LruMap<string, string>(SESSION_MEMO_ENTRIES),
  }
  const releaseFallowAnalyzer = acquireFallowAnalyzer()
  const disposeCore = async () => {
    inspector.dispose()
    scheduler = undefined
    unbindHostRuntime()
    displayBackfill.stop()
    taskEventsLease.release()
    nativeCallLease.release()
    attemptAgentLease.release()
    hostSessions.release()
    transcriptMeta.release()
    taskEffort.release()
    effortCompute.release()
    overviewLease.release()
    presence.release()
    scheduleLease.release()
    await registration.dispose()
    await gambits.dispose()
    await schedulerStatus.stop()
    await runtime.stop()
    await retention.close()
    // Hand the lease to a successor core immediately instead of letting the TTL lapse.
    try {
      runnerStore.releaseLease(runtime.owner)
    } catch {
      // The lease expires on its own TTL if the store is unavailable.
    }
    for (const index of indexes.values()) index.close()
    indexes.clear()
    repository.close()
    await releaseFallowAnalyzer()
  }
  return { core, dispose: () => sectionAsync("core:dispose", disposeCore) }
}

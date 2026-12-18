import { registerColdDispatch } from "./runner/cold-dispatch.ts"
import { registerDispatchCache } from "./runner/dispatch-cache.ts"
import { registerConfiguredTaskReview } from "./planning/decision/review-tool.ts"
import { registerDecisionTool } from "./planning/decision/tool.ts"
import { configuredDecisions } from "./planning/decision/configured.ts"
import { registerResearchCompletion } from "./runner/role-completion-tools.ts"
import { roleFailureLimit } from "./runner/role-completion.ts"
import { configuredImplementorJudge } from "./runner/implementor-routing.ts"
import { configuredCommentJudge } from "./runner/pr-delivery/comment-triage.ts"
import { configuredCompletionJev } from "./runner/completion-jev.ts"
import { registerAuditTools } from "./audit/tools.ts"
import { acquireFallowAnalyzer } from "./audit/wasm-analyzer.ts"
import { registerBudget } from "./budget/server.ts"
import { registerRetention } from "./retention/rpc.ts"
import { Plugin } from "@opencode/plugin/effect"
import { Skill } from "@opencode/schema/skill"
import { dirname, join } from "node:path"
import { Effect } from "effect"
import { registerArchitect } from "./architect.ts"
import { agentRouteReader } from "./models/agent-route-apply.ts"
import { registerTaskTools, taskSubmitter } from "./tools.ts"
import { PlanTasker } from "./planning/tasking.ts"
import { registerTaskReads } from "./tasks/rpc.ts"
import { registerStreams } from "./streams/rpc.ts"
import { registerPlanningAgents, PLANNING_COMPLETION_TOOL } from "./planning/register.ts"
import { registerStackControls, StackControls } from "./planning/stack-tool.ts"
import { createStackReviewGate } from "./planning/stack-review-gate.ts"
import { autoMergeReviewAction } from "./planning/auto-merge.ts"
import { registerArchitectAutomation } from "./architect-automation.ts"
import {
  createPlanningDecisions,
  createPlanningReviews,
  registerPlanningReviewTicks,
  registerPlanningDecisionHooks,
  registerPlanningRpc,
  sessionMessageText,
} from "./planning/server.ts"
import { startDecision } from "./planning/decision/step.ts"
import {
  PlanDrafts,
  PlanResolver,
  PlanReviewer,
  registerPlanResolveTool,
  registerPlanTaskTool,
  registerPlanReviewTool,
  registerPlanningTools,
} from "./planning/tools.ts"
import { PlanningStore } from "./planning/store.ts"
import { projectKeyOfDirectory, projectSettings, setGlobalSetting } from "./projects/settings.ts"
import { worktreeCopyOnWriteOption } from "./projects/setting-schemas.ts"
import { nativeCopyOnWriteGitStrategy } from "./runner/native-worktree-strategy.ts"
import { projectKeyFor } from "./project-key.ts"
import { registerRunnerTools, submitPlanReceipt } from "./runner/tools.ts"
import {
  architectContextStubsMode,
  registerArchitectContextStubs,
  registerWorker,
} from "./runner/roles.ts"
import { architectCacheWindowMs } from "./runner/architect-routing.ts"
import { registerArchitectContact } from "./runner/architect-contact-rpc.ts"
import { registerSessionBindings } from "./runner/session-bindings-rpc.ts"
import type { ProjectIndex } from "./context/index.ts"
import { registerContextTools } from "./context/tools.ts"
import { ensureArchitectMap } from "./context/architect-map.ts"
import { registerProfileTools } from "./projects/profile-tools.ts"
import { ensureArchitectProfileGuidance, ensureSetupPointer } from "./projects/profile-guidance.ts"
import { freezePlanMap } from "./context/repo-map-store.ts"
import { registerTrajectoryTools } from "./trajectory/tools.ts"
import { authorize as authorizeRead } from "./observability/rpc.ts"
import { projectIdsFor } from "./project-key.ts"
import { registerProgress } from "./progress/native.ts"
import { registerRecoveryTools } from "./recovery/tools.ts"
import { prepareCheckpointGambits } from "./gambits/delivery/checkpoint.ts"
import { registerToolCallWrappers } from "./progress/tool-observation.ts"
import { registerToolResults } from "./tool-results.ts"
import { registerToolSignatures } from "./tool-signature.ts"
import { registerNativeInteraction } from "./verification/opencode/native-interaction-server.ts"
import { registerModelTools } from "./models/tools.ts"
import {
  authorizeModels,
  createModelsManagedUsagePriceProvider,
  registerModelsServer,
  REFRESH_CHECK_MS,
} from "./models/server.ts"
import { registerManagedUsageTools } from "./managed-usage/tools.ts"
import { startHeapSampler } from "./diagnostics/heap-sampler.ts"
import {
  sectionAsync,
  sectionEffect,
  stallProbe,
  timedHooks,
  timedRpc,
} from "./diagnostics/stall-probe.ts"
import { loadLazersCore } from "./core/load.ts"
import { nativeEventSubscriptions } from "./core/event-hub.ts"
import { guidanceLedgerFor, runbook } from "./guidance/index.ts"
import {
  canonicalProjectContexts,
  coreSnapshot,
  loadedProjectDirectories,
} from "./core/registry.ts"
import { registerProjects } from "./projects/rpc.ts"
import { registerProjectAgentInstructionDelivery } from "./projects/agent-instructions/delivery.ts"
import { registerPackagedAgentRequestComposition } from "./agents/request-composition.ts"
import { projectsDefaultsOf, setProjectOverviewDefaults } from "./projects/overview-store.ts"
import { taskDatabasePath, waitForWriteLock } from "./storage.ts"
import { registerCodeReview } from "./code-review/comparisons/rpc.ts"
import { registerCodeReviewIntegrations } from "./code-review/integrations/rpc.ts"
import { registerCodeReviewDiscussions } from "./code-review/discussions/rpc.ts"
import { registerReadReviewTool } from "./code-review/discussions/read-tool.ts"
import { registerGambitBuilder } from "./gambits/register.ts"
import { registerGambits } from "./gambits/rpc.ts"
import { registerSetupMcp } from "./projects/setup/mcp-transport.ts"
import { Inspector } from "./runner/xstate-inspector-contract.ts"

/**
 * Per-location adapter. OpenCode boots this once per location, so it only registers
 * this location's tools, RPCs and hooks and forwards to the per-process core (one
 * repository, runtime, recorder, index set and scheduler participant per project).
 */
export default Plugin.define({
  id: "lazers",
  effect: (ctx) =>
    Effect.gen(function* () {
      const dataDirectory = ctx.options.dataDirectory
      if (dataDirectory !== undefined && typeof dataDirectory !== "string") {
        return yield* Effect.die(new Error("LAZERS dataDirectory must be an absolute path string"))
      }
      const probe = stallProbe()
      probe.locations++
      const diagnosticsRoot = dirname(taskDatabasePath(dataDirectory))
      startHeapSampler({
        directory: join(diagnosticsRoot, "diagnostics"),
        context: () => ({
          locations: probe.locations,
          cores: coreSnapshot().length,
          // Per event-type set: listeners, the one live subscription and its owner location,
          // opened/handovers/gaps, first-seen vs duplicate vs unidentified deliveries and
          // retained id count/bytes.
          events: nativeEventSubscriptions(),
        }),
      })
      probe.configure({
        dataDirectory: diagnosticsRoot,
        log: (message, fields) => void Effect.runFork(Effect.logWarning(message, fields)),
        cores: () => coreSnapshot().length,
      })
      const handle = yield* Effect.acquireRelease(
        Effect.promise(() =>
          sectionAsync("core:acquire", () =>
            loadLazersCore(ctx, {
              ...(dataDirectory !== undefined ? { dataDirectory } : {}),
              projectID: ctx.location.project.id,
              projectDirectory: ctx.location.project.canonical,
              directory: ctx.location.directory,
              options: ctx.options,
            }),
          ),
        ),
        (acquired) => Effect.promise(() => acquired.release()),
      )
      const core = handle.core
      yield* core.workerAgentSetup.register(ctx)
      const { repository, runtime, progress } = core
      const projectID = ctx.location.project.id
      yield* sectionEffect("setup:Inspector", () =>
        timedRpc(ctx.rpc)
          .register(Inspector, {
            status: (input) =>
              Effect.promise(async () => {
                await authorizeRead(
                  ctx,
                  { sessionID: input.sessionID },
                  projectID,
                  repository.projectDirectory,
                  "read",
                )
                return core.inspector.status()
              }),
            start: (input) =>
              Effect.promise(async () => {
                await authorizeRead(
                  ctx,
                  { sessionID: input.sessionID },
                  projectID,
                  repository.projectDirectory,
                  "read",
                )
                const status = await core.inspector.start()
                if (status.enabled) setGlobalSetting(repository, "developerMode", true)
                return status
              }),
            stop: (input) =>
              Effect.promise(async () => {
                await authorizeRead(
                  ctx,
                  { sessionID: input.sessionID },
                  projectID,
                  repository.projectDirectory,
                  "read",
                )
                setGlobalSetting(repository, "developerMode", false)
                return core.inspector.stop()
              }),
          })
          .pipe(Effect.orDie, Effect.asVoid),
      )
      const projectKey =
        projectKeyOfDirectory(repository, repository.projectDirectory) ??
        (yield* Effect.promise(() => projectKeyFor(repository.projectDirectory))).key
      // OpenCode selects strategies from the canonical location's configuration, not a linked
      // checkout's. A linked checkout boot must not overwrite the canonical UI default.
      const canonical = ctx.location.directory === ctx.location.project.canonical
      const projectsDefaults = projectsDefaultsOf(ctx.options, canonical ? projectKey : undefined)
      if (canonical)
        yield* Effect.promise(() =>
          waitForWriteLock(() => setProjectOverviewDefaults(repository, projectsDefaults)),
        )
      yield* sectionEffect(
        "setup:WorktreeCopyOnWrite",
        Effect.gen(function* () {
          const option = worktreeCopyOnWriteOption(ctx.options.worktreeCopyOnWrite)
          const copyOnWriteOption =
            option?.enabled === true ? ctx.options.worktreeCopyOnWrite : true
          const enabled = () =>
            projectSettings(
              repository,
              projectKeyOfDirectory(repository, repository.projectDirectory) ?? projectKey,
              { worktreeCopyOnWrite: option?.enabled ?? false },
            ).worktreeCopyOnWrite
          yield* ctx.worktree.transform((editor) =>
            enabled()
              ? editor.add(
                  nativeCopyOnWriteGitStrategy({
                    projectDirectory: repository.projectDirectory,
                    copyOnWriteOption,
                    enabled,
                  }),
                )
              : undefined,
          )
        }),
      )
      yield* sectionEffect("setup:Retention", () =>
        registerRetention(ctx, core.retention).pipe(Effect.orDie),
      )
      yield* sectionEffect("setup:Budget", () =>
        registerBudget(ctx, fetch, core.usageCache).pipe(Effect.orDie),
      )
      // The checkout index is built on first use and shared by locations on one directory.
      const projectIndex = new Proxy({} as ProjectIndex, {
        get: (_, property) => {
          const index = core.indexFor(ctx.location.directory)
          const value = Reflect.get(index, property)
          return typeof value === "function" ? value.bind(index) : value
        },
      })
      yield* sectionEffect("setup:ContextTools", () => registerContextTools(ctx, projectIndex))
      yield* sectionEffect("setup:NativeInteraction", () =>
        registerNativeInteraction(ctx).pipe(Effect.orDie),
      )
      yield* sectionEffect("setup:TaskTools", () =>
        registerTaskTools(ctx, repository, projectIndex, core.verificationDefaults, () =>
          core.runtime.fallowGate(),
        ),
      )
      yield* sectionEffect("setup:ModelTools", () => registerModelTools(ctx, repository))
      const agentRoutes = agentRouteReader(repository)
      yield* sectionEffect("setup:GambitBuilder", () =>
        registerGambitBuilder(ctx, agentRoutes).pipe(Effect.orDie),
      )
      yield* sectionEffect("setup:ModelsServer", () =>
        registerModelsServer(ctx, repository, undefined, undefined, {
          prewarmDecision: true,
          backgroundRefreshMs: REFRESH_CHECK_MS,
        }).pipe(Effect.orDie),
      )
      const managedUsagePriceProvider = createModelsManagedUsagePriceProvider(ctx, repository)
      yield* sectionEffect("setup:ManagedUsageTools", () =>
        registerManagedUsageTools({
          ctx,
          store: core.managedUsageStore,
          projectID,
          projectDirectory: repository.projectDirectory,
          priceProvider: managedUsagePriceProvider,
        }),
      )
      yield* sectionEffect("setup:Architect", () => registerArchitect(ctx, agentRoutes))
      yield* sectionEffect("setup:Gambits", () =>
        registerGambits(ctx, core.gambits, projectID, repository.projectDirectory).pipe(
          Effect.orDie,
        ),
      )
      // This location's audit tools run on this module copy's analyzer; the core holds its own.
      yield* Effect.acquireRelease(Effect.sync(acquireFallowAnalyzer), (release) =>
        Effect.promise(release),
      )
      // Disposable native worktrees under the canonical root, for profile proofs and test audits.
      const nativeWorkspace = {
        create: ({ base, name }: { base: string; name: string }) =>
          runtime.host.worktree({
            base,
            directory: join(`${repository.projectDirectory}.worktrees`, name),
          }),
        remove: (directory: string) => runtime.host.removeWorktree(directory),
      }
      yield* sectionEffect("setup:AuditTools", () =>
        registerAuditTools(
          ctx,
          repository,
          (sessionID) => core.runtime.attemptBaseForSession(sessionID),
          nativeWorkspace,
        ),
      )
      yield* sectionEffect("setup:ProfileTools", () =>
        registerProfileTools(ctx, repository, {
          dataDirectory: dirname(taskDatabasePath(dataDirectory)),
          workspace: nativeWorkspace,
        }),
      )
      const decisionModels = configuredDecisions(ctx, repository)
      const completionJudge = configuredCompletionJev(decisionModels)
      runtime.setCompletionJevJudge(completionJudge)
      runtime.setImplementorJudge(configuredImplementorJudge(decisionModels))
      runtime.setCommentJudge(configuredCommentJudge(decisionModels))
      const planningDecisions = createPlanningDecisions(decisionModels, repository, projectID)
      const sessionAgents = core.sessionAgents
      yield* sectionEffect("setup:PackagedAgentRequests", () =>
        registerPackagedAgentRequestComposition(ctx),
      )
      yield* sectionEffect("setup:AgentInstructionDelivery", () =>
        registerProjectAgentInstructionDelivery(ctx, repository, projectID),
      )
      yield* timedHooks(ctx.session, "session").hook("prompt", (prompt) =>
        Effect.promise(async () => {
          // Recorded and delivered without ever delaying the prompt; a failure here is invisible.
          void (async () => {
            const id = String(prompt.sessionID)
            let agent = sessionAgents.get(id)
            if (agent === undefined) {
              agent = String(
                (await Effect.runPromise(ctx.session.get({ sessionID: prompt.sessionID }))).agent,
              )
              sessionAgents.set(id, agent)
            }
            startDecision(planningDecisions, {
              sessionID: id,
              messageID: String(prompt.messageID),
              text: prompt.prompt.text,
              agent,
            })
          })().catch(() => undefined)
          await guidanceLedgerFor(repository).refreshNativeBoundary(
            core.host.messages,
            String(prompt.sessionID),
          )
          await runtime.observeArchitectPrompt(prompt.sessionID, prompt.messageID)
          // The map joins the Architect's cached prefix at its first prompt; orientation must
          // never block the prompt, so a failure leaves the session without it.
          await ensureArchitectMap(ctx.session, repository, prompt.sessionID).catch(() => false)
          await ensureArchitectProfileGuidance(ctx.session, repository, prompt.sessionID).catch(
            () => false,
          )
          await ensureSetupPointer(ctx.session, repository, prompt.sessionID).catch(() => false)
        }),
      )
      yield* sectionEffect("setup:Streams", () =>
        registerStreams(ctx, {
          databasePath: repository.path,
          context: {
            projectID,
            projectDirectory: repository.projectDirectory,
            projectIds: projectIdsFor,
            read: (run) => repository.read(run),
            assertRead: async (sessionID) => {
              await authorizeRead(
                ctx,
                { sessionID },
                projectID,
                repository.projectDirectory,
                "read",
              )
            },
            // The Models sources carry over their RPC's check: an eligible session and the
            // RPC's own permission on the selected resources (`src/models/server.ts`); the
            // Trajectory sources carry over the observability RPC's (`authorize`, resources ["*"]).
            assertAction: async (sessionID, action, resources) => {
              if (action === "lz-inspect-trajectory") {
                await authorizeRead(
                  ctx,
                  { sessionID },
                  projectID,
                  repository.projectDirectory,
                  action,
                )
                return
              }
              await authorizeModels(
                ctx,
                sessionID,
                projectID,
                action,
                [...(resources ?? [repository.projectDirectory])],
                new AbortController().signal,
              )
            },
          },
        }).pipe(Effect.orDie),
      )
      yield* sectionEffect("setup:CodeReview", () =>
        Effect.gen(function* () {
          yield* registerCodeReview(ctx, repository, runtime.store, projectID).pipe(Effect.orDie)
          yield* registerCodeReviewIntegrations(ctx, repository, runtime.store, projectID).pipe(
            Effect.orDie,
          )
          yield* registerCodeReviewDiscussions(ctx, repository, runtime.store, projectID).pipe(
            Effect.orDie,
          )
          yield* registerReadReviewTool(ctx, repository, runtime.store, projectID).pipe(
            Effect.orDie,
          )
        }),
      )
      yield* registerDispatchCache(ctx, runtime.store)
      yield* registerColdDispatch(ctx, runtime.store, runtime.host)
      yield* sectionEffect("setup:Worker", () =>
        registerWorker(
          ctx,
          runtime.store,
          agentRoutes,
          runtime.delegatedAgentCapacity,
          () => core.wake(),
          (sessionID) => runtime.checkIdleSubmission(sessionID),
        ),
      )
      yield* sectionEffect("setup:TaskReads", () =>
        registerTaskReads(ctx, repository, runtime).pipe(Effect.orDie),
      )
      yield* ctx.skill.transform((editor) => {
        editor.add(
          Skill.Info.make({
            id: Skill.ID.make("lz-gh-stack"),
            name: Skill.Name.make("GitHub pull requests and stacks"),
            description:
              "Use when planning GitHub delivery, publishing a standalone PR, adopting a PR into a dependent stack, or checking what can merge.",
            path: Skill.Info.fields.path.make("skill://lz-gh-stack/SKILL.md"),
            content: runbook("planning-github"),
          }),
        )
      })
      yield* sectionEffect("setup:PlanningAgents", () => registerPlanningAgents(ctx, agentRoutes))
      yield* registerPlanningDecisionHooks(ctx, planningDecisions)
      yield* registerPlanningRpc(ctx, repository, projectID).pipe(Effect.orDie)
      const planningReviews = createPlanningReviews(
        ctx,
        repository,
        agentRoutes,
        core.host.messages,
        core.host,
        {
          tool: () => PLANNING_COMPLETION_TOOL,
          failureLimit: (agent) => roleFailureLimit(ctx.options.completionFailureLimits, agent),
        },
      )
      yield* registerResearchCompletion(
        ctx,
        repository,
        runtime.host,
        core.gambits,
        planningReviews,
        completionJudge,
      )
      yield* registerPlanningReviewTicks(planningReviews, repository.projectDirectory)
      yield* sectionEffect("setup:PlanningTools", () =>
        Effect.gen(function* () {
          const store = new PlanningStore(repository)
          yield* registerPlanningTools(
            ctx,
            new PlanDrafts(repository, projectID, Date.now, (planningID, reason) =>
              planningReviews.cancelForPlanning(planningID, reason),
            ),
          )
          const stackControls = new StackControls(
            repository,
            projectID,
            repository.projectDirectory,
            undefined,
            () => core.wake(),
            (targetID, signal) => runtime.reconcileTaskPR(targetID, signal),
            async (input) => {
              await runtime.replanTaskPR(input)
            },
            createStackReviewGate(repository, repository.projectDirectory),
          )
          runtime.setPrReviewActionHandler((action, lease) =>
            autoMergeReviewAction({
              repository,
              controls: stackControls,
              directory: repository.projectDirectory,
              action,
              lease,
            }),
          )
          yield* registerStackControls(ctx, stackControls)
          yield* registerPlanResolveTool(
            ctx,
            new PlanResolver(
              store,
              projectID,
              sessionMessageText((sessionID, messageID) => core.host.message(sessionID, messageID)),
            ),
          )
          yield* registerPlanTaskTool(
            ctx,
            new PlanTasker({
              store,
              projectID,
              submitTask: taskSubmitter(ctx, repository, core.verificationDefaults, () =>
                core.runtime.fallowGate(),
              ),
              submitPlan: (input, sessionID, beforeCommit) =>
                submitPlanReceipt(
                  core.runtime,
                  async (planID) => {
                    return freezePlanMap(
                      repository,
                      planID,
                      core.runtime.store.planWorkspaceDirectory(planID),
                      repository.projectDirectory,
                    )
                  },
                  input,
                  sessionID,
                  beforeCommit,
                ),
              headCommit: async (sessionID) =>
                (await core.runtime.creatorPlanWorkspace(sessionID)).observation.head,
              cancelReviews: (planningID, reason) =>
                planningReviews.cancelForPlanning(planningID, reason),
              timeoutDefaults: core.verificationDefaults,
            }),
          )
          yield* registerPlanReviewTool(
            ctx,
            new PlanReviewer(
              store,
              planningReviews,
              projectID,
              () => {
                const key = projectKeyOfDirectory(repository, repository.projectDirectory)
                return key ? projectSettings(repository, key).planningAutoDispatch : true
              },
              ctx.location.directory,
              guidanceLedgerFor(repository),
            ),
          )
        }),
      )
      const stubsMode = architectContextStubsMode(ctx.options.architectContextStubs)
      if (stubsMode !== "off")
        yield* sectionEffect("setup:ContextStubs", () =>
          registerArchitectContextStubs(ctx, {
            mode: stubsMode,
            cacheWindowMs: architectCacheWindowMs(
              ctx.options.architectCacheWindowMs ?? ctx.options.architectIdleWindowMs,
            ),
          }),
        )
      yield* sectionEffect("setup:ArchitectContact", () =>
        registerArchitectContact(
          ctx,
          runtime.store,
          () => core.wake(),
          (sessionID, messageID) => runtime.resumeArchitectOutcome(sessionID, messageID),
        ).pipe(Effect.orDie),
      )
      yield* sectionEffect("setup:SessionBindings", () =>
        registerSessionBindings(ctx, runtime.store).pipe(Effect.orDie),
      )
      yield* sectionEffect("setup:Projects", () =>
        registerProjects(ctx, repository, {
          projectID: ctx.location.project.id,
          sessionOf: async (id) => {
            const session = await runtime.host.session(id, { messages: false })
            return session?.projectID === projectID
              ? {
                  id: session.id,
                  archived: session.archived,
                  ...(session.agent ? { agent: session.agent } : {}),
                }
              : null
          },
          loaded: loadedProjectDirectories,
          wake: core.wake,
          dataDirectory: dirname(taskDatabasePath(dataDirectory)),
          reloadWorktreeStrategies: async (key) => {
            await Promise.all(
              canonicalProjectContexts<Plugin.Context>(
                repository.path,
                (directory) => projectKeyOfDirectory(repository, directory) === key,
              ).map((owner) => Effect.runPromise(owner.worktree.reload())),
            )
          },
          proofWorkspace: {
            create: ({ base, name }) =>
              runtime.host.worktree({
                base,
                directory: join(`${repository.projectDirectory}.worktrees`, name),
              }),
            remove: (directory) => runtime.host.removeWorktree(directory),
          },
          defaults: projectsDefaults,
        }).pipe(Effect.orDie),
      )
      if (ctx.options.setupMcpApp === true)
        yield* sectionEffect(
          "setup:SetupMcp",
          registerSetupMcp(ctx, {
            databasePath: repository.path,
            projectKey,
          }),
        )
      yield* sectionEffect("setup:ArchitectAutomation", () => registerArchitectAutomation(ctx))
      yield* sectionEffect("setup:RunnerTools", () =>
        registerRunnerTools(ctx, runtime, async (planID) => {
          return freezePlanMap(
            repository,
            planID,
            runtime.store.planWorkspaceDirectory(planID),
            repository.projectDirectory,
          )
        }),
      )
      yield* sectionEffect("setup:Progress", () =>
        Effect.sync(() => guidanceLedgerFor(repository)).pipe(
          Effect.flatMap((guidanceLedger) =>
            registerProgress(
              ctx,
              progress,
              projectID,
              (sessionID, type) => runtime.observeArchitectSourceEvent(sessionID, type),
              () => core.wake(),
              core.host.messages,
              (sessionID) => guidanceLedger.clearSession(sessionID),
              (event) => core.questionAttention.observe(event),
            ),
          ),
        ),
      )
      yield* sectionEffect("setup:TrajectoryTools", () =>
        registerTrajectoryTools(ctx, runtime.store),
      )
      yield* sectionEffect("setup:DecideTool", () => registerDecisionTool(ctx, decisionModels))
      yield* sectionEffect("setup:TaskReview", () =>
        registerConfiguredTaskReview(ctx, decisionModels),
      )
      yield* sectionEffect("setup:RecoveryTools", () =>
        registerRecoveryTools(ctx, repository, core.host.messages, {
          decisions: decisionModels,
          steer: (input) => core.host.steerWorker!(input),
          wake: () => core.wake(),
          gambitGuidance: (command) =>
            prepareCheckpointGambits(repository, core.indexFor(command.source.workspace), command),
        }),
      )
      yield* sectionEffect("setup:ToolSignatures", () => registerToolSignatures(ctx))
      yield* sectionEffect("setup:ToolResults", () => registerToolResults(ctx, projectID))
      yield* sectionEffect("setup:ToolCallWrappers", () =>
        registerToolCallWrappers(ctx, progress, projectID),
      )
      yield* ctx.storage.set("loaded", true)
      yield* Effect.logInfo("LAZERS loaded", {
        host: ctx.app.version,
        database: repository.path,
        schema: repository.schemaDrift(),
      })
    }),
})

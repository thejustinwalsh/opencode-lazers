import { installAuditHistorySchema } from "../../audit/history.ts"
import { GambitStore } from "../../gambits/store.ts"
import { installRepositorySnapshotSchema } from "../../context/repository-snapshots.ts"
import { installHostMessageSchema } from "../../core/host-messages.ts"
import { ensureObservationRevision } from "../../observability/source-revision.ts"
import { ensureModelAssignmentViewSchema } from "../../models/assignment-view.ts"
import { ensureModelCandidatesSchema } from "../../models/candidate-store.ts"
import { ensureDecisionViewSchema } from "../../models/decision-store.ts"
import { ensureDecisionProjectionSchema } from "../../models/decision-projection.ts"
import { installModelEvidenceTables } from "../../models/source-store.ts"
import { ensureProjectOverviewSchema } from "../../projects/overview-store.ts"
import { installHandoffSchema } from "../../recovery/handoff/store.ts"
import { installRetentionSchema } from "../../retention/store.ts"
import { RunnerStore } from "../../runner/store.ts"
import { installDelegatedAgentCapacitySchema } from "../../runner/delegated-agent-capacity.ts"
import { installRetainedVerificationSchema } from "../../runner/retained-verification/store.ts"
import { installVerificationProbeSchema } from "../../verification/probe/store.ts"
import { installVerificationResourceSchema } from "../../verification/resources/store.ts"
import { installScheduleTriggers } from "../../tasks/schedule/schema.ts"
import { installSessionStampSchema } from "../../progress/session-stamps.ts"
import { schemaModules } from "../../database-schema.ts"
import { ManagedUsageStore } from "../../managed-usage/store.ts"
import { ensureProjectionStateSchema, openProjectionState } from "../../projections/lifecycle.ts"
import { hostSessionSeedProjection } from "../../host-sessions/state.ts"
import { taskEventsProjection } from "../../events/task-events-refresh.ts"
import { installGuidanceSchema } from "../../guidance/index.ts"
import { nativeCallDisplayProjection } from "../../progress/native-call-display.ts"
import { projectOverviewProjection } from "../../projects/overview-store.ts"
import { completionToastInstallation } from "../../projects/review-attention/server.ts"
import { transcriptMetaSeedProjection } from "../../transcript-meta/schema.ts"
import { ensureTaskEffortSchema, taskEffortSeedProjection } from "../../trajectory/effort-store.ts"
import { installAttemptAgentSchema } from "../../trajectory/attempt-agent-schema.ts"
import { attemptAgentProjection } from "../../trajectory/attempt-agent-projection.ts"
import { installRoleCompletions } from "../../runner/role-completion.ts"
import { installPublication } from "../../runner/publication/store.ts"
import { installStackWatchSchema } from "../../runner/stack-watch/store.ts"
import { installQuestionAttentionSchema } from "../../runner/question-attention.ts"
import { installPrDeliverySchema } from "../../runner/pr-delivery/store.ts"
import {
  installExtensions,
  type InstallationParticipant,
  type InstallationStep,
} from "./contract.ts"
import { codeReviewInstallationExtensions } from "./review.ts"
import { integrationReviewInstallationExtension } from "./integration-review.ts"
import { contextSearchInstallation } from "./context-search.ts"
import type { TaskRepository } from "../../storage.ts"
import type { LazersCoreInfo } from "../../core/core.ts"

type InstallationInfo = Pick<LazersCoreInfo, "projectDirectory" | "projectID" | "options">

const databaseProjections = [
  taskEventsProjection,
  nativeCallDisplayProjection,
  projectOverviewProjection,
  attemptAgentProjection,
] as const

const projectSeeds = [
  hostSessionSeedProjection,
  transcriptMetaSeedProjection,
  taskEffortSeedProjection,
] as const

function installModelSchemas(repository: TaskRepository) {
  const sources = schemaModules["model-sources"]
  repository.installSchema(
    "model-sources",
    sources.generation,
    sources.tables,
    installModelEvidenceTables,
  )
  // ModelEvidenceStore uses a connection `once` key instead of installSchema; claim it in this
  // same transaction so a later consumer does not move the DDL outside the startup boundary.
  repository.sharedConnection.once(`model-evidence@${sources.generation}`, () => {})
  ensureDecisionViewSchema(repository.sharedConnection)
  if (!ensureDecisionProjectionSchema(repository.sharedConnection))
    throw new Error("Unable to install model decision projections: source schemas are unavailable")
  repository.installSchema(
    "observability",
    schemaModules.observability.generation,
    schemaModules.observability.tables,
    ensureObservationRevision,
  )
}

function installVerificationSchemas(repository: TaskRepository) {
  repository.installSchema(
    "verification-resources",
    schemaModules["verification-resources"].generation,
    schemaModules["verification-resources"].tables,
    installVerificationResourceSchema,
  )
  repository.installSchema(
    "verification-probes",
    schemaModules["verification-probes"].generation,
    schemaModules["verification-probes"].tables,
    installVerificationProbeSchema,
  )
  repository.installSchema(
    "retained-verification",
    schemaModules["retained-verification"].generation,
    schemaModules["retained-verification"].tables,
    (db) => {
      installRetainedVerificationSchema(db)
      installScheduleTriggers(db)
    },
  )
}

function installCoreProjectionSchemas(repository: TaskRepository, info: InstallationInfo) {
  ensureModelCandidatesSchema(repository)
  ensureModelAssignmentViewSchema(repository)
  ensureProjectOverviewSchema(repository)
  ensureTaskEffortSchema(repository)
  ensureProjectionStateSchema(repository)
  const attemptAgent = schemaModules["trajectory-attempt-agent"]
  repository.installSchema(
    "trajectory-attempt-agent",
    attemptAgent.generation,
    attemptAgent.tables,
    installAttemptAgentSchema,
  )
  repository.atomic((db) => {
    for (const projection of databaseProjections)
      openProjectionState(db, projection.name, projection.generation)
    for (const projection of projectSeeds)
      openProjectionState(db, projection.name, projection.generation, info.projectDirectory)
  })
}

function installRuntimeSchemas(repository: TaskRepository) {
  repository.installSchema(
    "guidance",
    schemaModules.guidance.generation,
    schemaModules.guidance.tables,
    installGuidanceSchema,
  )
  void new RunnerStore(repository)
  installSessionStampSchema(repository)
  installHostMessageSchema(repository)
  repository.installSchema(
    "delegated-agent-capacity",
    schemaModules["delegated-agent-capacity"].generation,
    schemaModules["delegated-agent-capacity"].tables,
    installDelegatedAgentCapacitySchema,
  )
  installRetentionSchema(repository)
  installRoleCompletions(repository)
  installPublication(repository)
  repository.installSchema(
    "runner-stack-watch",
    schemaModules["runner-stack-watch"].generation,
    schemaModules["runner-stack-watch"].tables,
    installStackWatchSchema,
  )
  new ManagedUsageStore(repository)
  new GambitStore(repository)
  repository.installSchema(
    "recovery-handoff",
    schemaModules["recovery-handoff"].generation,
    schemaModules["recovery-handoff"].tables,
    installHandoffSchema,
  )
  repository.atomic((db) => {
    // Retire legacy hooks on current tables. Leave old database rows untouched.
    db.exec(`
      DROP TRIGGER IF EXISTS automata_link_plan;
      DROP TRIGGER IF EXISTS automata_link_node;
      DROP TRIGGER IF EXISTS automata_link_task;
      DROP TRIGGER IF EXISTS automata_link_planning;
      DROP TRIGGER IF EXISTS automata_link_renewal;
    `)
    installScheduleTriggers(db)
  })
}

const baseStorage: InstallationParticipant = {
  name: "storage-base",
  install: (repository) => repository.installRequiredBaseSchemas(),
}

/**
 * Install every module required by plugin startup before `acquireLazersCore` can create hooks,
 * projections, workers, indexes, or later RPC registrations.
 */
export function requiredDatabaseSteps(info: InstallationInfo): readonly InstallationStep[] {
  return [
    baseStorage,
    { name: "runtime-storage", install: installRuntimeSchemas },
    {
      name: "core-projections",
      install: (repo: TaskRepository) => installCoreProjectionSchemas(repo, info),
    },
    {
      name: "repository-snapshots",
      install: installRepositorySnapshotSchema,
    },
    {
      name: "verification-state",
      install: installVerificationSchemas,
    },
    {
      name: "models",
      install: installModelSchemas,
    },
    {
      name: "audit-history",
      install: installAuditHistorySchema,
    },
    ...contextSearchInstallation,
    ...codeReviewInstallationExtensions,
    {
      name: "runner-pr-delivery",
      ...schemaModules["runner-pr-delivery"],
      install: installPrDeliverySchema,
    },
    {
      name: "runner-question-attention",
      ...schemaModules["runner-question-attention"],
      install: installQuestionAttentionSchema,
    },
    completionToastInstallation,
    integrationReviewInstallationExtension,
  ] as const
}

export function installRequiredDatabase(repository: TaskRepository, info: InstallationInfo): void {
  installExtensions(repository, requiredDatabaseSteps(info))
}

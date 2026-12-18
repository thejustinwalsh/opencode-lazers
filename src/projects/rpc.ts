import type { Plugin } from "@opencode/plugin/effect"
import { Agent } from "@opencode/schema/agent"
import { Session } from "@opencode/schema/session"
import type { Database } from "bun:sqlite"
import { Effect } from "effect"
import { isAbsolute } from "node:path"
import { timedRpc } from "../diagnostics/stall-probe.ts"
import type { TaskRepository } from "../storage.ts"
import { NativeSettingsOutput, Projects, ReviewAttentionAction } from "./contract.ts"
import type {
  CompletionAttentionInput,
  CompletionSweep,
  ProfileOutcomeView,
  ProfileRevisionView,
  ProfileView,
  ProjectScope,
  CapacityScope,
  CapacityStatusView,
  SetupStartedView,
  SetupStatusView,
  ReviewAttentionView,
  ProjectsListing,
  ProjectsOutcome,
} from "./contract.ts"
import {
  acknowledgeCompletionAttention,
  claimCompletionToast,
  completionOwner,
  pendingAttentionPageIn,
} from "./review-attention/server.ts"
import { pauseRecords, setPause } from "./pause.ts"
import type { PauseScope } from "./pause.ts"
import { ProjectCodeError, projectForDirectory, projects, setProjectCode } from "./registry.ts"
import { GambitStore } from "../gambits/store.ts"
import { runbook } from "../guidance/index.ts"
import { startSetupSession } from "./setup-session.ts"
import type { SetupSessionApi } from "./setup-session.ts"
import { isLoaded, liveDirectories } from "./scope.ts"
import {
  globalSettings,
  projectKeyOfDirectory,
  projectSettings,
  setGlobalSetting,
  setProjectSetting,
  setRootCapacityLimit,
  clearRootCapacityLimit,
} from "./settings.ts"
import { capacityStatus } from "../runner/capacity/status.ts"
import { physicalWorkspaceKey } from "../runner/plan-workspace/binding.ts"
import { repoMapSource } from "../context/repo-map-store.ts"
import { credentialLikeEnv, parseProfile, profileDiff } from "./profile.ts"
import { proveProfile } from "./profile-proof.ts"
import type { ProofWorkspace } from "./profile-proof.ts"
import {
  activeProfileForKey,
  activeProfileRevisionForKey,
  activateRevision,
  profileRevisions,
} from "./profile-store.ts"
import type { ProfileRevisionRow } from "./profile-store.ts"
import { reviewTimingDefs } from "./setting-schemas.ts"
import type { GlobalSettings, ProjectSettings } from "./settings.ts"
import { projectSettingsDefaultsFor, projectsDefaultsFor } from "./overview-store.ts"
import type { ProjectsDefaults } from "./overview-store.ts"
import {
  readProjectAgentSupplement,
  writeProjectAgentSupplement,
} from "./agent-instructions/store.ts"
import { projectAgentInstructionView } from "./agent-instructions/view.ts"

import { projectSetupSummaryIn } from "./setup/summary.ts"

type Controls = TaskRepository

const refuse = (
  refusal: Extract<ProjectsOutcome, { ok: false }>["refusal"],
  message: string,
): Extract<ProjectsOutcome, { ok: false }> => ({ ok: false, refusal, message })
const OK: ProjectsOutcome = { ok: true }

// Live review actions also store runner metadata (e.g. head and commentBatch).
const CurrentReviewAttentionAction = ReviewAttentionAction.strip()

function parseStoredActionJSON(json: string): unknown {
  try {
    return JSON.parse(json)
  } catch {
    return undefined
  }
}

const reviewAttentionFilterConnections = new WeakSet<Database>()

/** Reject corrupt live actions before LIMIT, without loading a larger candidate page into JS. */
function registerReviewAttentionFilter(db: Database) {
  if (reviewAttentionFilterConnections.has(db)) return
  db.function(
    "lz_valid_review_attention_action",
    { deterministic: true, directOnly: true },
    (json: unknown) =>
      typeof json === "string" &&
      CurrentReviewAttentionAction.safeParse(parseStoredActionJSON(json)).success
        ? 1
        : 0,
  )
  reviewAttentionFilterConnections.add(db)
}

/** Architect-contact pause, per checkout in the runner table; the project is paused when any is. */
function architectContactReason(repository: Pick<TaskRepository, "read">, paths: string[]) {
  return repository.read((db) => {
    for (const path of paths) {
      const row = db
        .query<{ reason: string }, [string]>(
          "SELECT reason FROM runner_architect_contact WHERE project_directory=? AND state='paused'",
        )
        .get(path)
      if (row) return { reason: row.reason }
    }
    return null
  })
}

function profileState(repository: Controls, key: string) {
  const active = activeProfileForKey(repository, key)
  return {
    state: active ? ("active" as const) : ("none" as const),
    ...(active ? { revision: active.revision } : {}),
  }
}

const revisionView = (row: ProfileRevisionRow): ProfileRevisionView => ({
  revision: row.revision,
  state: row.state,
  profile: row.profile,
  author:
    row.author.kind === "architect"
      ? { kind: "architect", sessionID: row.author.sessionID }
      : { kind: "owner" },
  reason: row.reason,
  createdAt: row.createdAt,
  ...(row.state === "superseded" && row.decidedAt !== undefined
    ? { supersededAt: row.decidedAt }
    : {}),
  proofs: row.proofs,
  ...(row.mapPreview ? { mapPreview: row.mapPreview } : {}),
  credentialLikeEnv: row.profile.env.filter(credentialLikeEnv),
})

/**
 * Everything the Projects section showed through the removed `list` read, read fresh from the
 * shared database: kept as the parity oracle of `project_overview` until the old reads go
 * (panel-streams Task 14).
 */
function listProjects(
  repository: Controls,
  loaded: () => Iterable<string>,
  defaults: ProjectsDefaults = {},
): ProjectsListing {
  const live = liveDirectories(loaded)
  const pauses = pauseRecords(repository)
  const resolvedDefaults = projectsDefaultsFor(repository, defaults)
  const pauseOf = (scope: PauseScope) => {
    const record = pauses.find((candidate) =>
      scope.kind === "global"
        ? candidate.scope.kind === "global"
        : candidate.scope.kind === "project" && candidate.scope.key === scope.key,
    )
    return record ? { reason: record.reason, by: record.by, at: record.at } : null
  }
  return {
    projects: projects(repository).map((project) => ({
      key: project.key,
      code: project.code,
      name: project.name,
      checkouts: project.paths,
      loaded: isLoaded(project.paths, live),
      pause: pauseOf({ kind: "project", key: project.key }),
      architectContact: architectContactReason(repository, project.paths),
      settings: projectSettings(
        repository,
        project.key,
        projectSettingsDefaultsFor(repository, project.key, resolvedDefaults),
      ),
      profile: profileState(repository, project.key),
    })),
    globalPause: pauseOf({ kind: "global" }),
    globalSettings: globalSettings(repository, resolvedDefaults.global),
  }
}

const projectExists = (repository: Controls, key: string) =>
  projects(repository).some((project) => project.key === key)

function guarded(repository: Controls, scope: ProjectScope, act: () => void): ProjectsOutcome {
  if (scope.kind === "project" && !projectExists(repository, scope.key))
    return refuse("PROJECT_MISSING", "That project is not registered.")
  try {
    act()
    return OK
  } catch (error) {
    return refuse("SETTING_INVALID", error instanceof Error ? error.message : String(error))
  }
}

/** The stored revisions of a project as the owner sees them; shared with the Architect's tool. */
export function profileViewOf(repository: Controls, key: string): ProfileView {
  const revisions = profileRevisions(repository, key)
  const active = activeProfileForKey(repository, key)
  const activeRow = active ? revisions.find((row) => row.id === active.revisionID) : undefined
  const legacy = projects(repository)
    .find((project) => project.key === key)
    ?.paths.map((path) => repoMapSource(repository, path))
    .find(Boolean)
  return {
    key,
    ...(activeRow ? { active: revisionView(activeRow) } : {}),
    history: revisions.filter((row) => row.state === "superseded").map(revisionView),
    ...(legacy ? { legacySource: { include: legacy.include, exclude: legacy.exclude } } : {}),
    setupDismissedAt: projectSettings(repository, key).setupDismissedAt,
  }
}

/** What a loaded location can say about one of its own OpenCode project's sessions. */
export type ProjectSession = { id: string; agent?: string; archived: boolean }

/** The operations behind `lz.projects`; separate from registration so tests call them directly. */
export function projectsOperations(
  repository: Controls,
  options: {
    loaded: () => Iterable<string>
    defaults?: ProjectsDefaults
    /** Runs after an unpause so a held project dispatches on the next tick. */
    wake?: () => void
    /** Where proofs run: the native worktree adapter of this location. */
    proofWorkspace?: ProofWorkspace
    /** Receipts of proof runs are written under this directory. */
    dataDirectory?: string
    /** Reads a session of this location's project; the setup notice answers only for those. */
    sessionOf?: (sessionID: string) => Promise<ProjectSession | null>
    /** Creates and prompts the setup Architect session. */
    setupSession?: SetupSessionApi
  },
) {
  /** This location's own project, when the calling session is one of its sessions. */
  const setupProject = async (
    sessionID: string,
  ): Promise<{ key: string; code: string } | Extract<ProjectsOutcome, { ok: false }>> => {
    const session = await options.sessionOf?.(sessionID).catch(() => null)
    const key = projectKeyOfDirectory(repository, repository.projectDirectory)
    if (session?.id !== sessionID || !key)
      return {
        ok: false,
        refusal: "PROJECT_NOT_LOADED",
        message: "That session does not belong to a registered project of this location.",
      }
    return { key, code: projectForDirectory(repository, repository.projectDirectory)?.code ?? "" }
  }
  const saveRefusal = (message: string): ProfileOutcomeView => ({
    ok: false,
    refusal: "PROJECT_NOT_LOADED",
    message,
  })
  return {
    profile: (key: string) => profileViewOf(repository, key),
    verification(before?: number) {
      const project = projectForDirectory(repository, repository.projectDirectory)
      if (!project) return null
      return repository.read((db) => {
        const summary = projectSetupSummaryIn(db, { ...project, checkouts: project.paths })
        const active = activeProfileRevisionForKey(repository, project.key)
        const page = db
          .query<
            { revision: number; author: string; reason: string; createdAt: number },
            [string, number]
          >(
            `SELECT revision, author_kind AS author, reason, created_at AS createdAt
           FROM lazers_profile_revisions
           WHERE project_key=? AND state='superseded' AND revision<?
           ORDER BY revision DESC LIMIT 11`,
          )
          .all(project.key, before ?? Number.MAX_SAFE_INTEGER)
        const history = page.slice(0, 10)
        return {
          summary,
          active: active ? revisionView(active) : null,
          history,
          next: page.length > history.length ? history.at(-1)!.revision : null,
        }
      })
    },
    async saveProfile(input: {
      key: string
      profile: unknown
      reason: string
      proofTargets?: Record<string, string[]>
    }): Promise<ProfileOutcomeView> {
      if (!projectExists(repository, input.key))
        return { ok: false, refusal: "PROJECT_MISSING", message: "That project is not registered." }
      if (projectKeyOfDirectory(repository, repository.projectDirectory) !== input.key)
        return saveRefusal(
          "Proving a profile needs this project's own checkout; open the project to set it up.",
        )
      if (!options.proofWorkspace || !options.dataDirectory)
        return saveRefusal("This location cannot create a proof worktree.")
      const parsed = parseProfile(input.profile)
      if (!parsed.ok) {
        const [first] = parsed.issues
        return {
          ok: false,
          refusal: "PROFILE_INVALID",
          message: first ? `${first.path || "profile"}: ${first.message}` : "Invalid profile",
        }
      }
      const proof = await proveProfile({
        projectDirectory: repository.projectDirectory,
        dataDirectory: options.dataDirectory,
        profile: parsed.profile,
        ...(input.proofTargets ? { proofTargets: input.proofTargets } : {}),
        workspace: options.proofWorkspace,
        repository,
      })
      const before = activeProfileForKey(repository, input.key)?.profile
      const row = activateRevision(repository, {
        projectKey: input.key,
        profile: parsed.profile,
        author: { kind: "owner" },
        reason: input.reason,
        proofs: proof.proofs,
        mapPreview: proof.mapPreview,
      })
      return {
        ok: true,
        revision: row.revision,
        proofs: row.proofs,
        mapPreview: proof.mapPreview,
        changes: profileDiff(before, parsed.profile),
      }
    },
    async setupStatus(sessionID: string): Promise<SetupStatusView> {
      const project = await setupProject(sessionID)
      if ("ok" in project) return project
      const state = profileState(repository, project.key)
      return {
        skillReviewDue: state.state === "active" && new GambitStore(repository).skillReviewDue(),
        ok: true,
        key: project.key,
        code: project.code,
        state: state.state,
        dismissed: projectSettings(repository, project.key).setupDismissedAt !== null,
      }
    },
    async startSetup(sessionID: string, skillsOnly = false): Promise<SetupStartedView> {
      const project = await setupProject(sessionID)
      if ("ok" in project) return project
      if (!options.setupSession)
        return {
          ok: false,
          refusal: "PROJECT_NOT_LOADED",
          message: "This location cannot create a setup session.",
        }
      try {
        const started = await startSetupSession(options.setupSession, {
          directory: repository.projectDirectory,
          code: project.code,
          projectKey: project.key,
          ...(skillsOnly ? { title: "Update project skills" } : {}),
          text: skillsOnly
            ? "Update the worker skill assignments for this project. Call lz-project-profile in skill-map mode and follow its guidance."
            : `${runbook("project-setup")}\n\nStart with \`lz-project-profile\` in mode \`show\`.`,
        })
        if (!skillsOnly) setProjectSetting(repository, project.key, "setupDismissedAt", undefined)
        return { ok: true, sessionID: started.sessionID }
      } catch (error) {
        return {
          ok: false,
          refusal: "PROJECT_NOT_LOADED",
          message: `Could not start the setup session: ${error instanceof Error ? error.message : String(error)}`,
        }
      }
    },
    async reviewAttention(
      sessionID: string,
      completionCursor = 0,
      completionSweep?: CompletionSweep,
    ): Promise<ReviewAttentionView> {
      const project = await setupProject(sessionID)
      if ("ok" in project) return project
      const rows = repository.read((db) => {
        registerReviewAttentionFilter(db)
        const window = completionSweep
          ? pendingAttentionPageIn(
              db,
              repository.projectDirectory,
              completionCursor,
              completionSweep,
            )
          : undefined
        const completed =
          window?.completed ??
          db
            .query<{ sequence: number; action_id: string; action_json: string }, [string, number]>(
              `SELECT sequence,action_id,action_json FROM runner_pr_auto_merge_completions
             WHERE project_directory=? AND sequence>?
             ORDER BY sequence LIMIT 100`,
            )
            .all(repository.projectDirectory, completionCursor)
        const current = db
          .query<{ action_json: string }, [string]>(
            `SELECT action_json FROM runner_pr_review_actions
             WHERE project_directory=?
               AND (disposition IS NULL OR disposition='manual')
               AND CASE WHEN json_valid(action_json) THEN (
                 (json_extract(action_json,'$.kind') IN ('feedback','checkFailed','reviewSetup') AND attempts>0 AND due_at IS NOT NULL) OR json_extract(action_json,'$.kind')='humanReviewReady'
                 OR (
                   json_extract(action_json,'$.kind')='mergeReady'
                   AND (
                     EXISTS (
                       SELECT 1 FROM code_review_integration_targets target
                       WHERE target.project_directory=runner_pr_review_actions.project_directory
                         AND target.target_id=runner_pr_review_actions.target_id
                         AND coalesce(target.merge_policy,'manual') <> 'auto'
                     )
                     OR NOT EXISTS (
                       SELECT 1 FROM code_review_integration_targets target
                       JOIN runner_pr_review_watches watch
                         ON watch.project_directory=target.project_directory
                        AND watch.target_id=target.target_id
                       WHERE target.project_directory=runner_pr_review_actions.project_directory
                         AND target.target_id=runner_pr_review_actions.target_id
                         AND target.merge_policy='auto'
                         AND CASE WHEN json_valid(watch.snapshot)
                           THEN json_extract(watch.snapshot,'$.autoMergeAllowed')=1 ELSE 0 END
                         AND disposition IS NULL
                     )
                   )
                 )
               ) ELSE 0 END
               AND lz_valid_review_attention_action(action_json)=1
             ORDER BY rowid LIMIT 100`,
          )
          .all(repository.projectDirectory)
        return { completed, current, sweep: window?.sweep }
      })
      const actions = rows.current.flatMap((row) => {
        const action = CurrentReviewAttentionAction.safeParse(
          parseStoredActionJSON(row.action_json),
        )
        return action.success ? [action.data] : []
      })
      const completions = rows.completed.flatMap((row) => {
        const action = ReviewAttentionAction.safeParse(parseStoredActionJSON(row.action_json))
        if (
          !action.success ||
          action.data.kind !== "autoMergeCompleted" ||
          action.data.projectDirectory !== repository.projectDirectory ||
          action.data.id !== row.action_id
        )
          return []
        return [{ sequence: row.sequence, action: action.data }]
      })
      return {
        ok: true,
        actions,
        autoMergeCompletions: {
          items: completions,
          nextCursor: rows.completed.at(-1)?.sequence ?? null,
          ...(rows.sweep ? { sweep: rows.sweep } : {}),
        },
      }
    },
    async completionAttentionSession(input: CompletionAttentionInput): Promise<string | null> {
      const project = await setupProject(input.sessionID)
      if ("ok" in project) return null
      const owner = completionOwner(repository, input)
      if (!owner) return null
      const session = await options.sessionOf?.(owner).catch(() => null)
      return session?.id === owner &&
        session.agent === "architect" &&
        !session.archived &&
        completionOwner(repository, input) === owner
        ? owner
        : null
    },
    async claimCompletionToast(input: CompletionAttentionInput): Promise<boolean> {
      const project = await setupProject(input.sessionID)
      if ("ok" in project) return false
      return claimCompletionToast(repository, input)
    },
    async acknowledgeCompletionAttention(input: CompletionAttentionInput, signal?: AbortSignal) {
      const project = await setupProject(input.sessionID)
      if ("ok" in project) return false
      return acknowledgeCompletionAttention(repository, input, signal)
    },
    dismissSetup(key: string): ProjectsOutcome {
      if (!projectExists(repository, key))
        return refuse("PROJECT_MISSING", "That project is not registered.")
      setProjectSetting(repository, key, "setupDismissedAt", Date.now())
      return OK
    },
    resumeSetupNotice(key: string): ProjectsOutcome {
      if (!projectExists(repository, key))
        return refuse("PROJECT_MISSING", "That project is not registered.")
      setProjectSetting(repository, key, "setupDismissedAt", undefined)
      return OK
    },
    list: () => listProjects(repository, options.loaded, options.defaults),
    setCode(key: string, code: string): ProjectsOutcome {
      if (!projectExists(repository, key))
        return refuse("PROJECT_MISSING", "That project is not registered.")
      try {
        setProjectCode(repository, key, code)
        return OK
      } catch (error) {
        if (error instanceof ProjectCodeError)
          return refuse(
            error.code,
            error.code === "PROJECT_CODE_TAKEN"
              ? "Another project already uses that code."
              : "Use 2 to 4 capital letters, optionally followed by digits.",
          )
        throw error
      }
    },
    setPause(scope: ProjectScope, paused: boolean, reason: string): ProjectsOutcome {
      const outcome = guarded(repository, scope, () =>
        setPause(repository, scope, { paused, reason: reason.trim(), by: "owner" }),
      )
      if (outcome.ok && !paused) options.wake?.()
      return outcome
    },
    setSetting(scope: ProjectScope, name: string, value: unknown): ProjectsOutcome {
      const stored = value === null ? undefined : value
      const outcome = guarded(repository, scope, () =>
        scope.kind === "global"
          ? setGlobalSetting(repository, name as keyof GlobalSettings, stored as never)
          : setProjectSetting(
              repository,
              scope.key,
              name as keyof ProjectSettings,
              stored as never,
            ),
      )
      if (
        outcome.ok &&
        ((scope.kind === "global" &&
          (["globalSlots", "rootSlots"].includes(name) || Object.hasOwn(reviewTimingDefs, name))) ||
          (scope.kind === "project" && (name === "limit" || name === "repositoryReview")))
      )
        options.wake?.()
      return outcome
    },
    agentInstructionSupplement(key: string, agentID: string) {
      if (!projectExists(repository, key))
        return refuse("PROJECT_MISSING", "That project is not registered.")
      try {
        return {
          ok: true as const,
          supplement: readProjectAgentSupplement(repository, key, agentID),
        }
      } catch (error) {
        return refuse("SETTING_INVALID", error instanceof Error ? error.message : String(error))
      }
    },
    setAgentInstructionSupplement(input: {
      key: string
      agentID: string
      expectedRevision: number
      instructions: string | null
    }) {
      if (!projectExists(repository, input.key))
        return refuse("PROJECT_MISSING", "That project is not registered.")
      try {
        return {
          ok: true as const,
          result: writeProjectAgentSupplement(repository, {
            projectKey: input.key,
            agentID: input.agentID,
            expectedRevision: input.expectedRevision,
            instructions: input.instructions,
          }),
        }
      } catch (error) {
        return refuse("SETTING_INVALID", error instanceof Error ? error.message : String(error))
      }
    },
    capacityStatus(
      scope: CapacityScope,
    ): { ok: true; status: CapacityStatusView } | Extract<ProjectsOutcome, { ok: false }> {
      if (scope.kind !== "global" && !projectExists(repository, scope.projectKey))
        return refuse("PROJECT_MISSING", "That project is not registered.")
      if (scope.kind === "root" && !isAbsolute(scope.rootKey))
        return refuse("SETTING_INVALID", "A root capacity scope needs an absolute root path.")
      try {
        const status = capacityStatus(
          repository,
          scope.kind === "root"
            ? { ...scope, rootKey: physicalWorkspaceKey(scope.rootKey) }
            : scope.kind === "project"
              ? { kind: "project", projectKey: scope.projectKey }
              : { kind: "global" },
        )
        return { ok: true, status }
      } catch (error) {
        return refuse("SETTING_INVALID", error instanceof Error ? error.message : String(error))
      }
    },
    setCapacitySetting(
      scope: ProjectScope,
      name: "globalSlots" | "rootSlots" | "limit",
      value: number | null,
    ): ProjectsOutcome {
      const valid =
        (scope.kind === "global" && name !== "limit") ||
        (scope.kind === "project" && name === "limit")
      if (!valid)
        return refuse("SETTING_INVALID", "Choose a capacity setting that belongs to this scope.")
      return this.setSetting(scope, name, value)
    },
    setRootCapacity(projectKey: string, rootKey: string, limit: number | null): ProjectsOutcome {
      if (!projectExists(repository, projectKey))
        return refuse("PROJECT_MISSING", "That project is not registered.")
      if (!isAbsolute(rootKey))
        return refuse("SETTING_INVALID", "A root capacity scope needs an absolute root path.")
      const outcome = guarded(repository, { kind: "project", key: projectKey }, () =>
        setRootCapacityLimit(repository, projectKey, physicalWorkspaceKey(rootKey), limit),
      )
      if (outcome.ok) options.wake?.()
      return outcome
    },
    clearRootCapacity(projectKey: string, rootKey: string): ProjectsOutcome {
      if (!projectExists(repository, projectKey))
        return refuse("PROJECT_MISSING", "That project is not registered.")
      if (!isAbsolute(rootKey))
        return refuse("SETTING_INVALID", "A root capacity scope needs an absolute root path.")
      const outcome = guarded(repository, { kind: "project", key: projectKey }, () =>
        clearRootCapacityLimit(repository, projectKey, physicalWorkspaceKey(rootKey)),
      )
      if (outcome.ok) options.wake?.()
      return outcome
    },
  }
}

export function registerProjects(
  ctx: Pick<Plugin.Context, "rpc" | "permission" | "session" | "agent">,
  repository: Controls,
  options: Parameters<typeof projectsOperations>[1] & {
    /** This location's OpenCode project id, for the caller's session check. */
    projectID: string
    /** Reload the canonical project's selected worktree strategy after its opt-in changes. */
    reloadWorktreeStrategies?: (key: string) => Promise<void>
  },
) {
  const operations = projectsOperations(repository, {
    ...options,
    setupSession: options.setupSession ?? ctx.session,
  })
  const assertCapacityPermission = (
    sessionID: string,
    action: "lz-project-capacity-read" | "lz-project-capacity-write",
    scope: ProjectScope | CapacityScope,
  ) =>
    Effect.promise(async () => {
      const session = await Effect.runPromise(
        ctx.session.get({ sessionID: Session.ID.make(sessionID) }),
      )
      if (session.id !== sessionID || session.projectID !== options.projectID || !session.agent)
        throw new Error("Capacity Settings require a live session in this OpenCode project.")
      const target =
        scope.kind === "root"
          ? [scope.rootKey]
          : scope.kind === "project"
            ? (projects(repository).find(
                (project) => project.key === ("projectKey" in scope ? scope.projectKey : scope.key),
              )?.paths ?? [repository.projectDirectory])
            : ["*"]
      return Effect.runPromise(
        ctx.permission.assert({
          sessionID: Session.ID.make(sessionID),
          agent: Agent.ID.make(session.agent),
          action,
          resources: target,
        }),
      )
    })
  const assertAgentInstructionPermission = (
    sessionID: string,
    action: "lz-project-agent-instructions-read" | "lz-project-agent-instructions-write",
    key: string,
  ) =>
    Effect.promise(async () => {
      const session = await Effect.runPromise(
        ctx.session.get({ sessionID: Session.ID.make(sessionID) }),
      )
      if (session.id !== sessionID || session.projectID !== options.projectID || !session.agent)
        throw new Error(
          "Project agent instructions require a live session in this OpenCode project.",
        )
      if (projectKeyOfDirectory(repository, repository.projectDirectory) !== key)
        throw new Error(
          "Open the selected project's native location to edit its agent instructions.",
        )
      const project = projects(repository).find((candidate) => candidate.key === key)
      if (!project) throw new Error("That project is not registered.")
      return Effect.runPromise(
        ctx.permission.assert({
          sessionID: Session.ID.make(sessionID),
          agent: Agent.ID.make(session.agent),
          action,
          resources: project.paths.length ? project.paths : [repository.projectDirectory],
        }),
      )
    })
  const currentAgent = (agentID: string) =>
    Effect.runPromise(ctx.agent.get({ agentID: Agent.ID.make(agentID) }))
      .then((agent) => agent.data)
      .catch(() => null)
  const assertNativeSettingsRead = (sessionID: string) =>
    Effect.promise(async () => {
      const session = await Effect.runPromise(
        ctx.session.get({ sessionID: Session.ID.make(sessionID) }),
      )
      if (session.id !== sessionID || session.projectID !== options.projectID || !session.agent)
        throw new Error("LAZERS settings require a live session in this OpenCode project.")
      return Effect.runPromise(
        ctx.permission.assert({
          sessionID: Session.ID.make(sessionID),
          agent: Agent.ID.make(session.agent),
          action: "read",
          resources: ["*"],
        }),
      )
    })
  return timedRpc(ctx.rpc).register(Projects, {
    nativeSettings: (input) =>
      assertNativeSettingsRead(input.sessionID).pipe(
        Effect.flatMap(() => Effect.sync(() => NativeSettingsOutput.parse(operations.list()))),
      ),
    setupStatus: (input) => Effect.promise(() => operations.setupStatus(input.sessionID)),
    startSetup: (input) =>
      Effect.promise(() => operations.startSetup(input.sessionID, input.skillsOnly)),
    dismissSetup: (input) => Effect.sync(() => operations.dismissSetup(input.key)),
    resumeSetupNotice: (input) => Effect.sync(() => operations.resumeSetupNotice(input.key)),
    reviewAttention: (input) =>
      Effect.promise(() =>
        operations.reviewAttention(input.sessionID, input.completionCursor, input.completionSweep),
      ),
    completionAttentionSession: (input) =>
      Effect.promise(() => operations.completionAttentionSession(input)),
    claimCompletionToast: (input) => Effect.promise(() => operations.claimCompletionToast(input)),
    acknowledgeCompletionAttention: (input) =>
      Effect.promise((signal) => operations.acknowledgeCompletionAttention(input, signal)),
    verification: ({ before }) => Effect.sync(() => operations.verification(before)),
    saveProfile: (input) =>
      Effect.tryPromise({
        try: () => operations.saveProfile(input),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }).pipe(Effect.orDie),
    setCode: (input) => Effect.sync(() => operations.setCode(input.key, input.code)),
    setPause: (input) =>
      Effect.sync(() => operations.setPause(input.scope, input.paused, input.reason ?? "")),
    setSetting: (input) =>
      Effect.promise(async () => {
        const outcome = operations.setSetting(input.scope, input.name, input.value)
        if (outcome.ok && input.scope.kind === "project" && input.name === "worktreeCopyOnWrite")
          await options.reloadWorktreeStrategies?.(input.scope.key)
        return outcome
      }),
    agentInstructions: (input) =>
      assertAgentInstructionPermission(
        input.sessionID,
        "lz-project-agent-instructions-read",
        input.key,
      ).pipe(
        Effect.flatMap(() =>
          Effect.promise(async () => {
            const agent = await currentAgent(input.agentID)
            if (!agent)
              return {
                ok: false as const,
                refusal: "AGENT_NOT_FOUND" as const,
                message: `OpenCode has no agent named ${input.agentID}.`,
              }
            const state = operations.agentInstructionSupplement(input.key, input.agentID)
            return state.ok
              ? {
                  ok: true as const,
                  view: projectAgentInstructionView(input.key, agent, state.supplement),
                }
              : state
          }),
        ),
      ),
    setAgentInstructions: (input) =>
      assertAgentInstructionPermission(
        input.sessionID,
        "lz-project-agent-instructions-write",
        input.key,
      ).pipe(
        Effect.flatMap(() =>
          Effect.promise(async () => {
            const agent = await currentAgent(input.agentID)
            if (!agent)
              return {
                ok: false as const,
                refusal: "AGENT_NOT_FOUND" as const,
                message: `OpenCode has no agent named ${input.agentID}.`,
              }
            const updated = operations.setAgentInstructionSupplement(input)
            if (!updated.ok) return updated
            if (!updated.result.ok)
              return {
                ok: false as const,
                refusal: "REVISION_CONFLICT" as const,
                message: "Project agent instructions changed since this view was loaded.",
                current: projectAgentInstructionView(input.key, agent, updated.result.current),
              }
            return {
              ok: true as const,
              view: projectAgentInstructionView(input.key, agent, updated.result.supplement),
            }
          }),
        ),
      ),
    capacityStatus: (input) =>
      assertCapacityPermission(input.sessionID, "lz-project-capacity-read", input.scope).pipe(
        Effect.flatMap(() => Effect.sync(() => operations.capacityStatus(input.scope))),
      ),
    setCapacitySetting: (input) =>
      assertCapacityPermission(input.sessionID, "lz-project-capacity-write", input.scope).pipe(
        Effect.flatMap(() =>
          Effect.sync(() => operations.setCapacitySetting(input.scope, input.name, input.value)),
        ),
      ),
    setRootCapacity: (input) =>
      assertCapacityPermission(input.sessionID, "lz-project-capacity-write", {
        kind: "root",
        projectKey: input.projectKey,
        rootKey: input.rootKey,
      }).pipe(
        Effect.flatMap(() =>
          Effect.sync(() =>
            operations.setRootCapacity(input.projectKey, input.rootKey, input.limit),
          ),
        ),
      ),
    clearRootCapacity: (input) =>
      assertCapacityPermission(input.sessionID, "lz-project-capacity-write", {
        kind: "root",
        projectKey: input.projectKey,
        rootKey: input.rootKey,
      }).pipe(
        Effect.flatMap(() =>
          Effect.sync(() => operations.clearRootCapacity(input.projectKey, input.rootKey)),
        ),
      ),
  })
}

import { schemaModules } from "../database-schema.ts"
import { activeProfile } from "../projects/profile-store.ts"
import type { TaskRepository } from "../storage.ts"
import {
  buildRepoMap,
  deriveSourceDefinition,
  mapInventory,
  sourceFiles,
  taskRepoMap,
  type RepoMap,
  type SourceDefinition,
} from "./repo-map.ts"
import type { MapSeed } from "./repo-map-ranking.ts"

type Storage = Pick<TaskRepository, "read" | "atomic">

/** Tables, per project source setting, and per session delivery facts. */
export function installRepoMapSchema(repository: TaskRepository): void {
  const module = schemaModules["repo-map"]
  repository.installSchema("repo-map", module.generation, module.tables, (db) => {
    db.exec(`
      DROP TABLE IF EXISTS context_workspaces;
      DROP TABLE IF EXISTS context_cache;
      DROP TABLE IF EXISTS context_publications;
      CREATE TABLE IF NOT EXISTS repo_map_sources (
        project_directory TEXT PRIMARY KEY, include TEXT NOT NULL, exclude TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS repo_maps (
        plan_id TEXT PRIMARY KEY, hash TEXT NOT NULL, tokens INTEGER NOT NULL,
        files INTEGER NOT NULL, names INTEGER NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS repo_map_deliveries (
        session_id TEXT NOT NULL, task_id TEXT NOT NULL, plan_id TEXT,
        role TEXT NOT NULL CHECK(role IN ('worker','architect')),
        map_hash TEXT, map_tokens INTEGER, source_context_tokens INTEGER,
        delivered_at INTEGER NOT NULL, PRIMARY KEY(session_id, task_id)
      );
    `)
  })
}

/** The project's stored source definition, if one was set; the default derivation applies otherwise. */
export function repoMapSource(
  repository: Pick<TaskRepository, "read">,
  directory: string,
): SourceDefinition | undefined {
  const row = repository.read((db) =>
    db
      .query<{ include: string; exclude: string }, [string]>(
        "SELECT include,exclude FROM repo_map_sources WHERE project_directory=?",
      )
      .get(directory),
  )
  if (!row) return undefined
  try {
    return { include: JSON.parse(row.include), exclude: JSON.parse(row.exclude) }
  } catch {
    return undefined
  }
}

/** The current source authority and its origin, for consumers that need provenance as well as bytes. */
export async function currentRepoMapSource(
  repository: Pick<TaskRepository, "read">,
  directory: string,
  projectDirectory: string = directory,
): Promise<{ source: SourceDefinition; origin: "profile" | "stored" | "derived" }> {
  const { definition, origin } = await currentSourceSelection(
    repository,
    directory,
    projectDirectory,
  )
  return { source: definition, origin }
}

/**
 * The current selected source paths for retrieval. Keep this on the same authority as the
 * orientation map: active profile, stored filter, then the derived checkout default.
 */
async function currentSourceSelection(
  repository: Pick<TaskRepository, "read">,
  directory: string,
  projectDirectory: string,
): Promise<{
  definition: SourceDefinition
  profileRevision: number | null
  origin: "profile" | "stored" | "derived"
}> {
  const profile = activeProfile(repository, projectDirectory)
  const stored = profile ? undefined : repoMapSource(repository, projectDirectory)
  const definition = profile?.profile.source ?? stored ?? (await deriveSourceDefinition(directory))
  return {
    definition,
    profileRevision: profile?.revisionID ?? null,
    origin: profile ? "profile" : stored ? "stored" : "derived",
  }
}

export async function currentSourceFiles(
  repository: Pick<TaskRepository, "read">,
  directory: string,
  projectDirectory: string = directory,
): Promise<{ files: string[]; definition: SourceDefinition; profileRevision: number | null }> {
  const selection = await currentSourceSelection(repository, directory, projectDirectory)
  return {
    files: await sourceFiles(directory, selection.definition, {
      ...(selection.profileRevision !== null ? { anyExtension: true } : {}),
    }),
    ...selection,
  }
}

/**
 * Build the bounded map for a checkout, ranked by usage (no task seed: the Architect session
 * start and planning reviews). The source is, in order: the project's confirmed profile (any
 * language, exported names for TypeScript only), a stored source filter, else the derived
 * default. `projectDirectory` names the project whose profile applies; it defaults to the
 * checkout.
 */
export async function currentRepoMap(
  repository: Pick<TaskRepository, "read">,
  directory: string,
  projectDirectory: string = directory,
): Promise<RepoMap> {
  const selection = await currentSourceSelection(repository, directory, projectDirectory)
  return await buildRepoMap(directory, selection.definition, {
    ...(selection.profileRevision !== null ? { anyExtension: true } : {}),
  })
}

/**
 * The bounded map ranked for one task: the same source selection and cached inventory as
 * `currentRepoMap`, scored by the task's seed instead of usage alone. The same task and repo
 * state yield the same bytes.
 */
export async function currentTaskRepoMap(
  repository: Pick<TaskRepository, "read">,
  directory: string,
  seed: MapSeed,
  projectDirectory: string = directory,
): Promise<RepoMap> {
  const selection = await currentSourceSelection(repository, directory, projectDirectory)
  const inventory = await mapInventory(directory, selection.definition, {
    ...(selection.profileRevision !== null ? { anyExtension: true } : {}),
  })
  return await taskRepoMap(inventory, seed)
}

/** The plan's objective, a base ranking signal shared by the plan's worker maps. */
export function planObjectiveOf(
  repository: Pick<TaskRepository, "read">,
  planID: string,
): string | undefined {
  return repository.read((db) => {
    const table = db
      .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runner_plans'")
      .get()
    if (!table) return undefined
    const body = db
      .query<{ body: string }, [string]>("SELECT body FROM runner_plans WHERE id=?")
      .get(planID)?.body
    if (!body) return undefined
    try {
      const parsed = JSON.parse(body) as { objective?: unknown }
      return typeof parsed.objective === "string" && parsed.objective ? parsed.objective : undefined
    } catch {
      return undefined
    }
  })
}

/** The plan a worker session belongs to, from its attempt record. */
export function planOfSession(
  repository: Pick<TaskRepository, "read">,
  sessionID: string,
): string | undefined {
  return repository.read((db) => {
    const table = db
      .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runner_attempts'")
      .get()
    if (!table) return undefined
    return db
      .query<{ plan_id: string }, [string]>(
        "SELECT plan_id FROM runner_attempts WHERE session_id=?",
      )
      .get(sessionID)?.plan_id
  })
}

/** What an agent session was given at its start, joinable to attempts by session id. */
export function recordMapDelivery(
  repository: Storage,
  delivery: {
    sessionID: string
    taskID?: string
    planID?: string
    role: "worker" | "architect"
    map?: Pick<RepoMap, "hash" | "tokens">
    sourceContextTokens?: number
  },
): void {
  repository.atomic((db) => {
    db.query(
      `INSERT INTO repo_map_deliveries VALUES(?,?,?,?,?,?,?,?)
       ON CONFLICT(session_id,task_id) DO UPDATE SET plan_id=excluded.plan_id,
         map_hash=excluded.map_hash,map_tokens=excluded.map_tokens,
         source_context_tokens=excluded.source_context_tokens,delivered_at=excluded.delivered_at`,
    ).run(
      delivery.sessionID,
      delivery.taskID ?? "",
      delivery.planID ?? null,
      delivery.role,
      delivery.map?.hash ?? null,
      delivery.map?.tokens ?? null,
      delivery.sourceContextTokens ?? null,
      Date.now(),
    )
  })
}

/**
 * The block agents read. Its staleness line is part of the cached prefix; the sentences after
 * it say the map is a starting point and name the tool that verifies it before editing.
 */
export function repoMapBlock(map: RepoMap, asOf: "task start" | "session start"): string {
  return `## Repository map\nNames files and exports as of ${asOf}; it does not follow later edits. The map is a starting point, not the full repository. Verify with lz-source-search before editing. Use the host's read and grep for current content.\n\n${map.text}`
}

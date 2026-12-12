import { installScheduleTriggers } from "../tasks/schedule/schema.ts"
import type { Database } from "bun:sqlite"
import { z } from "zod"
import { schemaModules } from "../database-schema.ts"
import type { TaskRepository } from "../storage.ts"
import {
  GLOBAL_SCOPE,
  globalSettingDefs,
  reviewTimingDefs,
  projectSettingDefs,
  type GlobalSettings,
  type ProjectSettings,
  type SettingDef,
} from "./setting-schemas.ts"

/**
 * Two-level settings: every setting has exactly one level. A value stored here (set in
 * Settings) wins; a plugin option is only the default for a value never set; built-in defaults
 * come last. Storing `undefined` clears the value. Tables live in the `project-controls` module.
 */
export type { GlobalSettings, ProjectSettings }

const schemasOf = (defs: Record<string, SettingDef>) =>
  Object.fromEntries(Object.entries(defs).map(([name, def]) => [name, def.schema])) as Record<
    string,
    z.ZodType
  >
const builtInsOf = <T>(defs: Record<string, SettingDef>) =>
  Object.fromEntries(Object.entries(defs).map(([name, def]) => [name, def.builtIn])) as T
const globalSchema = schemasOf(globalSettingDefs)
const projectSchema = schemasOf(projectSettingDefs)

const builtInGlobal = builtInsOf<GlobalSettings>(globalSettingDefs)
const builtInProject = builtInsOf<ProjectSettings>(projectSettingDefs)

type Controls = Pick<TaskRepository, "read" | "atomic" | "changed">
const rootLimitName = (rootKey: string) => `rootLimit:${rootKey}`

export function installProjectControlsSchema(repository: TaskRepository): void {
  const module = schemaModules["project-controls"]
  repository.installSchema(
    "project-controls",
    module.generation,
    module.tables,
    createControlTables,
  )
}

/** The control tables, then the schedule projection's triggers on them (a no-op until it installs). */
export function createControlTables(db: Database): void {
  db.exec(`
      CREATE TABLE IF NOT EXISTS lazers_settings (
        scope TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY(scope, name)
      );
      CREATE TABLE IF NOT EXISTS lazers_dispatch_pause (
        scope TEXT PRIMARY KEY, state TEXT NOT NULL CHECK(state IN ('enabled','paused')),
        reason TEXT NOT NULL, by TEXT NOT NULL, updated_at INTEGER NOT NULL
      );
    `)
  installScheduleTriggers(db)
}

/** The project a checkout directory belongs to; undefined until the project is registered. */
export function projectKeyOfDirectory(
  repository: Pick<TaskRepository, "read">,
  directory: string,
): string | undefined {
  return repository.read(
    (db) =>
      db
        .query<{ key: string }, [string]>("SELECT key FROM lazers_project_paths WHERE path=?")
        .get(directory)?.key,
  )
}

function resolve<T extends Record<string, unknown>>(
  schema: Record<string, z.ZodType>,
  builtIn: T,
  defaults: Partial<T>,
  stored: Map<string, string>,
): T {
  const out: Record<string, unknown> = { ...builtIn }
  for (const name of Object.keys(schema) as (keyof T & string)[]) {
    const fallback = schema[name]!.safeParse(defaults[name])
    if (fallback.success && defaults[name] !== undefined) out[name] = fallback.data
    const raw = stored.get(name)
    if (raw === undefined) continue
    try {
      const parsed = schema[name]!.safeParse(JSON.parse(raw))
      if (parsed.success) out[name] = parsed.data
    } catch {
      // A corrupt stored value falls back to the default.
    }
  }
  return out as T
}

function storedValues(db: Database, scope: string) {
  return new Map(
    db
      .query<{ name: string; value: string }, [string]>(
        "SELECT name,value FROM lazers_settings WHERE scope=?",
      )
      .all(scope)
      .map((row) => [row.name, row.value]),
  )
}

export function globalSettings(
  repository: Pick<TaskRepository, "read">,
  defaults: Partial<GlobalSettings> = {},
): GlobalSettings {
  return resolve(
    globalSchema,
    builtInGlobal,
    defaults,
    repository.read((db) => storedValues(db, GLOBAL_SCOPE)),
  )
}

export function projectSettings(
  repository: Pick<TaskRepository, "read">,
  key: string,
  defaults: Partial<ProjectSettings> = {},
): ProjectSettings {
  return resolve(
    projectSchema,
    builtInProject,
    defaults,
    repository.read((db) => storedValues(db, key)),
  )
}

/** `globalSettings` inside an open transaction (the Projects overview refresh). */
export function globalSettingsIn(
  db: Database,
  defaults: Partial<GlobalSettings> = {},
): GlobalSettings {
  return resolve(globalSchema, builtInGlobal, defaults, storedValues(db, GLOBAL_SCOPE))
}

/**
 * `projectSettings` inside an open transaction (dispatch admission reads it there). A database
 * without the settings table yet reads as never set.
 */
export function projectSettingsIn(
  db: Database,
  key: string,
  defaults: Partial<ProjectSettings> = {},
): ProjectSettings {
  const table = db
    .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lazers_settings'")
    .get()
  return resolve(projectSchema, builtInProject, defaults, table ? storedValues(db, key) : new Map())
}

export function repositoryReviewIn(db: Database, directory: string) {
  const key = db
    .query<{ key: string }, [string]>("SELECT key FROM lazers_project_paths WHERE path=?")
    .get(directory)?.key
  return key ? projectSettingsIn(db, key).repositoryReview : builtInProject.repositoryReview
}

/**
 * An omitted plan workspaceMode is a project setup question: the project setting decides, and
 * its built-in default (isolated, the PR-based workflow) answers when nothing is stored. An
 * explicit mode on the submission is the Architect override and always wins.
 */
export function withProjectWorkspaceMode(
  input: unknown,
  repository: Pick<TaskRepository, "read">,
  directory: string,
): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input
  const raw = input as Record<string, unknown>
  if (raw.workspaceMode !== undefined) return input
  const key = projectKeyOfDirectory(repository, directory)
  if (!key) return input
  return { ...raw, workspaceMode: projectSettings(repository, key).planWorkspaceMode }
}

function write(
  repository: Controls,
  scope: string,
  schema: Record<string, z.ZodType>,
  name: string,
  value: unknown,
) {
  const rule = schema[name]
  if (!rule) throw new Error(`Unknown setting ${name}`)
  if (value !== undefined) {
    const parsed = rule.safeParse(value)
    if (!parsed.success) throw new Error(`Invalid ${name}: ${parsed.error.issues[0]?.message}`)
  }
  repository.atomic((db) => {
    if (value === undefined)
      db.query("DELETE FROM lazers_settings WHERE scope=? AND name=?").run(scope, name)
    else
      db.query(
        `INSERT INTO lazers_settings VALUES(?,?,?,?)
         ON CONFLICT(scope,name) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`,
      ).run(scope, name, JSON.stringify(value), Date.now())
    if (
      scope === GLOBAL_SCOPE &&
      Object.hasOwn(reviewTimingDefs, name) &&
      db
        .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runner_pr_review_watches'")
        .get()
    )
      db.query(
        `UPDATE runner_pr_deliveries SET next_wake_at=min(next_wake_at,?)
        WHERE (project_directory,target_id) IN (SELECT project_directory,target_id FROM runner_pr_review_watches)
        AND next_wake_at IS NOT NULL`,
      ).run(Date.now())
    if (
      name === "repositoryReview" &&
      db
        .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runner_pr_deliveries'")
        .get()
    ) {
      db.query(
        `UPDATE runner_pr_deliveries SET next_wake_at=min(next_wake_at,?) WHERE project_directory IN (SELECT path FROM lazers_project_paths WHERE key=?) AND state IN ('stacked','standalone')`,
      ).run(Date.now(), scope)
    }
    repository.changed()
  })
}

export function setGlobalSetting<K extends keyof GlobalSettings>(
  repository: Controls,
  name: K,
  value: GlobalSettings[K] | undefined,
): void {
  write(repository, GLOBAL_SCOPE, globalSchema, name, value)
}

export function setProjectSetting<K extends keyof ProjectSettings>(
  repository: Controls,
  key: string,
  name: K,
  value: ProjectSettings[K] | undefined,
): void {
  if (!key || key === GLOBAL_SCOPE) throw new Error("A project setting needs a project key")
  write(repository, key, projectSchema, name, value)
}

/**
 * A root override shares the project's durable settings scope but has its own stable key. `null`
 * explicitly removes the root ceiling; `undefined` clears the override and restores rootSlots.
 */
export function setRootCapacityLimit(
  repository: Controls,
  key: string,
  rootKey: string,
  value: number | null,
): void {
  if (!key || key === GLOBAL_SCOPE) throw new Error("A root setting needs a project key")
  if (!rootKey) throw new Error("A root setting needs a stable root key")
  const name = rootLimitName(rootKey)
  const schema = z.int().min(1).nullable()
  const parsed = schema.safeParse(value)
  if (!parsed.success)
    throw new Error(`Invalid root limit: ${parsed.error.issues[0]?.message ?? "invalid value"}`)
  write(repository, key, { [name]: schema }, name, value)
}

/** Clear the selected root's override so it inherits the current global root default. */
export function clearRootCapacityLimit(repository: Controls, key: string, rootKey: string): void {
  if (!key || key === GLOBAL_SCOPE) throw new Error("A root setting needs a project key")
  if (!rootKey) throw new Error("A root setting needs a stable root key")
  write(
    repository,
    key,
    { [rootLimitName(rootKey)]: z.int().min(1).nullable() },
    rootLimitName(rootKey),
    undefined,
  )
}

/** Stored root override, including explicit `null`; absence and invalid legacy values inherit. */
export function rootCapacityOverrideIn(
  db: Database,
  key: string,
  rootKey: string,
): { present: boolean; value: number | null } {
  const value = db
    .query<{ value: string }, [string, string]>(
      "SELECT value FROM lazers_settings WHERE scope=? AND name=?",
    )
    .get(key, rootLimitName(rootKey))?.value
  if (value === undefined) return { present: false, value: null }
  try {
    const parsed = z.int().min(1).nullable().safeParse(JSON.parse(value))
    return parsed.success ? { present: true, value: parsed.data } : { present: false, value: null }
  } catch {
    return { present: false, value: null }
  }
}

/** The worker spend ceiling for a checkout: a stored value, else the plugin option, else none. */
export function spendCeilingFor(
  repository: Pick<TaskRepository, "read">,
  directory: string,
  option: unknown,
): number | undefined {
  const defaults: Partial<ProjectSettings> =
    typeof option === "number" && option > 0 ? { spendCeilingTokens: option } : {}
  const key = projectKeyOfDirectory(repository, directory)
  const value = key
    ? projectSettings(repository, key, defaults).spendCeilingTokens
    : (defaults.spendCeilingTokens ?? null)
  return value ?? undefined
}

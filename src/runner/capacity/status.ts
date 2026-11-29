import type { Database } from "bun:sqlite"
import type { TaskRepository } from "../../storage.ts"
import { z } from "zod"
import {
  globalSettingsIn,
  projectSettingsIn,
  rootCapacityOverrideIn,
} from "../../projects/settings.ts"

const ACTIVE = `(
  a.kind='native' AND a.state='admitted'
  OR a.kind='runner' AND a.state='admitted'
     AND EXISTS (
       SELECT 1 FROM runner_attempts r
       WHERE r.id=a.attempt_id AND r.state IN ('preparing','running')
     )
)`

/** SQL-backed status rows; admission and Settings streams share the durable source tables. */
export const DELEGATED_CAPACITY_STATUS_TABLE = `(
  WITH root_scopes AS (
    SELECT project_key,root_key FROM delegated_agent_admissions WHERE root_key IS NOT NULL
    UNION
    SELECT scope,substr(name,11) FROM lazers_settings WHERE substr(name,1,10)='rootLimit:'
    UNION
    SELECT COALESCE(pp.key,'path:'||p.project_directory),
      CASE WHEN json_valid(body) THEN COALESCE(json_extract(body,'$.home.directory'),project_directory)
        ELSE p.project_directory END
    FROM runner_plans p
    LEFT JOIN lazers_project_paths pp ON pp.path=p.project_directory
  ),
  scopes AS (
    SELECT 'global' AS scope_kind,'global' AS project_key,'' AS root_key
    UNION ALL SELECT 'project',key,'' FROM lazers_projects
    UNION SELECT 'root',project_key,root_key FROM root_scopes WHERE root_key<>''
  ),
  raw AS (
    SELECT s.scope_kind,s.project_key,NULLIF(s.root_key,'') AS root_key,
      gs.value AS global_value,ps.value AS project_value,gd.value AS default_value,
      ro.value AS override_value,
      CASE WHEN gs.value IS NOT NULL AND json_valid(gs.value) AND
        (json_type(gs.value)='null' OR
         (json_type(gs.value)='integer' AND CAST(gs.value AS INTEGER)>=1)) THEN 1 ELSE 0 END
        AS global_valid,
      CASE WHEN ps.value IS NOT NULL AND json_valid(ps.value) AND
        (json_type(ps.value)='null' OR
         (json_type(ps.value)='integer' AND CAST(ps.value AS INTEGER)>=1)) THEN 1 ELSE 0 END
        AS project_valid,
      CASE WHEN gd.value IS NOT NULL AND json_valid(gd.value) AND
        (json_type(gd.value)='null' OR
         (json_type(gd.value)='integer' AND CAST(gd.value AS INTEGER)>=1)) THEN 1 ELSE 0 END
        AS default_valid,
      CASE WHEN ro.value IS NOT NULL AND json_valid(ro.value) AND
        (json_type(ro.value)='null' OR
         (json_type(ro.value)='integer' AND CAST(ro.value AS INTEGER)>=1)) THEN 1 ELSE 0 END
        AS override_valid
    FROM scopes s
    LEFT JOIN lazers_settings gs ON gs.scope='global' AND gs.name='globalSlots'
    LEFT JOIN lazers_settings gd ON gd.scope='global' AND gd.name='rootSlots'
    LEFT JOIN lazers_settings ps ON s.scope_kind IN ('project','root')
      AND ps.scope=s.project_key AND ps.name='limit'
    LEFT JOIN lazers_settings ro ON s.scope_kind='root'
      AND ro.scope=s.project_key AND ro.name='rootLimit:'||s.root_key
  ),
  limits AS (
    SELECT *,
      CASE WHEN global_valid=1 THEN json_extract(global_value,'$') END AS global_limit,
      CASE WHEN project_valid=1 THEN json_extract(project_value,'$') END AS project_limit,
      CASE WHEN override_valid=1 THEN json_extract(override_value,'$')
           WHEN default_valid=1 THEN json_extract(default_value,'$') END AS root_limit
    FROM raw
  ),
  usage AS (
    SELECT limits.*,
      (SELECT COUNT(*) FROM delegated_agent_admissions a WHERE ${ACTIVE}) AS global_active,
      (SELECT COUNT(*) FROM delegated_agent_admissions a
        WHERE a.project_key=limits.project_key AND ${ACTIVE}) AS project_active,
      (SELECT COUNT(*) FROM delegated_agent_admissions a
        WHERE a.project_key=limits.project_key AND a.root_key=limits.root_key AND ${ACTIVE})
        AS root_active,
      (SELECT COUNT(*) FROM delegated_agent_admissions a WHERE a.state='queued') AS global_queued,
      (SELECT COUNT(*) FROM delegated_agent_admissions a
        WHERE a.project_key=limits.project_key AND a.state='queued') AS project_queued,
      (SELECT COUNT(*) FROM delegated_agent_admissions a
        WHERE a.project_key=limits.project_key AND a.root_key=limits.root_key
          AND a.state='queued') AS root_queued
    FROM limits
  ),
  measured AS (
    SELECT *,
      CASE scope_kind WHEN 'global' THEN global_active
        WHEN 'project' THEN project_active ELSE root_active END AS active,
      CASE scope_kind WHEN 'global' THEN global_queued
        WHEN 'project' THEN project_queued ELSE root_queued END AS queued,
      CASE scope_kind WHEN 'global' THEN global_limit
        WHEN 'project' THEN CASE WHEN global_limit IS NULL THEN project_limit
          WHEN project_limit IS NULL THEN global_limit ELSE MIN(global_limit,project_limit) END
        ELSE CASE
          WHEN global_limit IS NULL AND project_limit IS NULL THEN root_limit
          WHEN global_limit IS NULL THEN CASE WHEN project_limit IS NULL THEN root_limit
            WHEN root_limit IS NULL THEN project_limit ELSE MIN(project_limit,root_limit) END
          WHEN project_limit IS NULL THEN CASE WHEN root_limit IS NULL THEN global_limit
            ELSE MIN(global_limit,root_limit) END
          WHEN root_limit IS NULL THEN MIN(global_limit,project_limit)
          ELSE MIN(global_limit,project_limit,root_limit) END
      END AS effective_limit,
      CASE scope_kind
        WHEN 'global' THEN CASE WHEN global_limit IS NULL THEN NULL
          ELSE global_limit-global_active END
        WHEN 'project' THEN CASE
          WHEN global_limit IS NULL THEN CASE WHEN project_limit IS NULL THEN NULL
            ELSE project_limit-project_active END
          WHEN project_limit IS NULL THEN global_limit-global_active
          ELSE MIN(global_limit-global_active,project_limit-project_active) END
        ELSE CASE
          WHEN global_limit IS NULL AND project_limit IS NULL AND root_limit IS NULL THEN NULL
          WHEN global_limit IS NULL AND project_limit IS NULL THEN root_limit-root_active
          WHEN global_limit IS NULL AND root_limit IS NULL THEN project_limit-project_active
          WHEN project_limit IS NULL AND root_limit IS NULL THEN global_limit-global_active
          WHEN global_limit IS NULL THEN MIN(project_limit-project_active,root_limit-root_active)
          WHEN project_limit IS NULL THEN MIN(global_limit-global_active,root_limit-root_active)
          WHEN root_limit IS NULL THEN MIN(global_limit-global_active,project_limit-project_active)
          ELSE MIN(global_limit-global_active,project_limit-project_active,root_limit-root_active)
        END
      END AS remaining_raw,
      CASE scope_kind
        WHEN 'global' THEN CASE WHEN global_limit IS NOT NULL AND global_active>=global_limit
          THEN 'global' END
        WHEN 'project' THEN CASE
          WHEN global_limit IS NOT NULL AND global_active>=global_limit THEN 'global'
          WHEN project_limit IS NOT NULL AND project_active>=project_limit THEN 'project' END
        ELSE CASE
          WHEN global_limit IS NOT NULL AND global_active>=global_limit THEN 'global'
          WHEN project_limit IS NOT NULL AND project_active>=project_limit THEN 'project'
          WHEN root_limit IS NOT NULL AND root_active>=root_limit THEN 'root' END
      END AS full_scope
    FROM usage
  )
  SELECT CASE scope_kind WHEN 'global' THEN 'global'
    WHEN 'project' THEN 'project:'||project_key
    ELSE 'root:'||json_array(project_key,root_key) END AS scope_id,
    scope_kind,project_key,root_key,
    CASE scope_kind WHEN 'global' THEN global_limit
      WHEN 'project' THEN project_limit ELSE root_limit END AS configured_limit,
    CASE scope_kind WHEN 'global' THEN CASE WHEN global_valid=1 THEN 'stored' ELSE 'built-in' END
      WHEN 'project' THEN CASE WHEN project_valid=1 THEN 'stored' ELSE 'built-in' END
      ELSE CASE WHEN override_valid=1 THEN 'root-override'
        WHEN default_valid=1 THEN 'root-default' ELSE 'built-in' END END AS configured_source,
    CASE WHEN scope_kind='root' AND override_valid<>1 THEN 'global.rootSlots' END AS inherited_from,
    active,queued,effective_limit,
    CASE WHEN remaining_raw IS NULL THEN NULL ELSE MAX(0,remaining_raw) END AS remaining,
    CASE WHEN full_scope IS NOT NULL THEN full_scope
      WHEN remaining_raw IS NULL THEN NULL
      WHEN scope_kind='global' THEN 'global'
      WHEN scope_kind='project' AND global_limit IS NOT NULL
        AND (project_limit IS NULL OR global_limit-global_active<=project_limit-project_active)
        THEN 'global'
      WHEN scope_kind='project' THEN 'project'
      WHEN global_limit IS NOT NULL
        AND (project_limit IS NULL OR global_limit-global_active<=project_limit-project_active)
        AND (root_limit IS NULL OR global_limit-global_active<=root_limit-root_active)
        THEN 'global'
      WHEN project_limit IS NOT NULL
        AND (root_limit IS NULL OR project_limit-project_active<=root_limit-root_active)
        THEN 'project'
      ELSE 'root' END AS limiting_scope,
    CASE WHEN remaining_raw<0 THEN 1 ELSE 0 END AS over_limit,
    CASE WHEN remaining_raw<=0 THEN queued ELSE 0 END AS blocked
  FROM measured
) AS delegated_capacity_status`

export type DelegatedCapacityStatus = {
  scopeID: string
  scopeKind: "global" | "project" | "root"
  projectKey: string
  rootKey: string | null
  configuredLimit: number | null
  configuredSource: "stored" | "built-in" | "root-override" | "root-default"
  inheritedFrom: string | null
  active: number
  queued: number
  effectiveLimit: number | null
  remaining: number | null
  limitingScope: "global" | "project" | "root" | null
  overLimit: boolean
  blocked: number
}

type Row = {
  scope_id: string
  scope_kind: DelegatedCapacityStatus["scopeKind"]
  project_key: string
  root_key: string | null
  configured_limit: number | null
  configured_source: DelegatedCapacityStatus["configuredSource"]
  inherited_from: string | null
  active: number
  queued: number
  effective_limit: number | null
  remaining: number | null
  limiting_scope: DelegatedCapacityStatus["limitingScope"]
  over_limit: number
  blocked: number
}

function capacityStatusIn(
  db: Database,
  scope:
    | { kind: "global" }
    | { kind: "project"; projectKey: string }
    | { kind: "root"; projectKey: string; rootKey: string },
): DelegatedCapacityStatus {
  const row = db
    .query<Row, [string, string | null, string | null, string | null, string | null]>(
      `SELECT * FROM ${DELEGATED_CAPACITY_STATUS_TABLE}
       WHERE scope_kind=? AND (? IS NULL OR project_key=?)
         AND (? IS NULL OR root_key=?)`,
    )
    .get(
      scope.kind,
      scope.kind === "global" ? null : scope.projectKey,
      scope.kind === "global" ? null : scope.projectKey,
      scope.kind === "root" ? scope.rootKey : null,
      scope.kind === "root" ? scope.rootKey : null,
    )
  if (!row) {
    if (scope.kind !== "root") throw new Error("Delegated-agent capacity scope is unavailable")
    return rootCapacityStatusIn(db, scope.projectKey, scope.rootKey)
  }
  return {
    scopeID: row.scope_id,
    scopeKind: row.scope_kind,
    projectKey: row.project_key,
    rootKey: row.root_key,
    configuredLimit: row.configured_limit,
    configuredSource: row.configured_source,
    inheritedFrom: row.inherited_from,
    active: row.active,
    queued: row.queued,
    effectiveLimit: row.effective_limit,
    remaining: row.remaining,
    limitingScope: row.limiting_scope,
    overLimit: row.over_limit === 1,
    blocked: row.blocked,
  }
}

type CapacityBound = {
  scope: "global" | "project" | "root"
  limit: number
  active: number
}

type RootUsage = {
  globalActive: number
  projectActive: number
  rootActive: number
  queued: number
}

function countRootStatusRows(db: Database, where: string, params: string[], queued = false) {
  const condition = queued
    ? "a.state='queued'"
    : `(
       a.kind='native' AND a.state='admitted'
       OR a.kind='runner' AND a.state='admitted' AND EXISTS (
         SELECT 1 FROM runner_attempts r
         WHERE r.id=a.attempt_id AND r.state IN ('preparing','running')
       )
     )`
  return db
    .query<{ count: number }, string[]>(
      `SELECT COUNT(*) AS count FROM delegated_agent_admissions a WHERE ${where} AND ${condition}`,
    )
    .get(...params)!.count
}

function rootUsage(db: Database, projectKey: string, rootKey: string): RootUsage {
  return {
    globalActive: countRootStatusRows(db, "1=1", []),
    projectActive: countRootStatusRows(db, "a.project_key=?", [projectKey]),
    rootActive: countRootStatusRows(db, "a.project_key=? AND a.root_key=?", [projectKey, rootKey]),
    queued: countRootStatusRows(
      db,
      "a.project_key=? AND a.root_key=?",
      [projectKey, rootKey],
      true,
    ),
  }
}

function capacityBounds(
  globalLimit: number | null,
  projectLimit: number | null,
  rootLimit: number | null,
  usage: RootUsage,
): CapacityBound[] {
  const candidates = [
    { scope: "global" as const, limit: globalLimit, active: usage.globalActive },
    { scope: "project" as const, limit: projectLimit, active: usage.projectActive },
    { scope: "root" as const, limit: rootLimit, active: usage.rootActive },
  ]
  return candidates.flatMap((bound) =>
    bound.limit === null ? [] : [{ ...bound, limit: bound.limit }],
  )
}

function capacityBoundsSummary(bounds: CapacityBound[]) {
  const effectiveLimit = bounds.length ? Math.min(...bounds.map((bound) => bound.limit)) : null
  const remainingRaw = bounds.length
    ? Math.min(...bounds.map((bound) => bound.limit - bound.active))
    : null
  const full = bounds.find((bound) => bound.active >= bound.limit)
  const nearest = [...bounds].sort(
    (left, right) => left.limit - left.active - (right.limit - right.active),
  )[0]
  return {
    effectiveLimit,
    remainingRaw,
    limitingScope: full?.scope ?? nearest?.scope ?? null,
    overLimit: bounds.some((bound) => bound.active > bound.limit),
  }
}

function hasValidRootDefault(db: Database) {
  const storedDefault = db
    .query<{ value: string }, []>(
      "SELECT value FROM lazers_settings WHERE scope='global' AND name='rootSlots'",
    )
    .get()?.value
  if (storedDefault === undefined) return false
  try {
    return z.int().min(1).nullable().safeParse(JSON.parse(storedDefault)).success
  } catch {
    return false
  }
}

function rootCapacityStatusIn(db: Database, projectKey: string, rootKey: string) {
  const globalSettings = globalSettingsIn(db)
  const projectSettings = projectSettingsIn(db, projectKey)
  const override = rootCapacityOverrideIn(db, projectKey, rootKey)
  const rootLimit = override.present ? override.value : globalSettings.rootSlots
  const usage = rootUsage(db, projectKey, rootKey)
  const summary = capacityBoundsSummary(
    capacityBounds(globalSettings.globalSlots, projectSettings.limit, rootLimit, usage),
  )
  const validDefault = hasValidRootDefault(db)
  return {
    scopeID: `root:${JSON.stringify([projectKey, rootKey])}`,
    scopeKind: "root" as const,
    projectKey,
    rootKey,
    configuredLimit: rootLimit,
    configuredSource: override.present
      ? ("root-override" as const)
      : validDefault
        ? ("root-default" as const)
        : ("built-in" as const),
    inheritedFrom: override.present ? null : "global.rootSlots",
    active: usage.rootActive,
    queued: usage.queued,
    effectiveLimit: summary.effectiveLimit,
    remaining: summary.remainingRaw === null ? null : Math.max(0, summary.remainingRaw),
    limitingScope: summary.limitingScope,
    overLimit: summary.overLimit,
    blocked: summary.remainingRaw !== null && summary.remainingRaw <= 0 ? usage.queued : 0,
  }
}

export function capacityStatus(
  repository: Pick<TaskRepository, "read">,
  scope:
    | { kind: "global" }
    | { kind: "project"; projectKey: string }
    | { kind: "root"; projectKey: string; rootKey: string },
): DelegatedCapacityStatus {
  return repository.read((db) => capacityStatusIn(db, scope))
}

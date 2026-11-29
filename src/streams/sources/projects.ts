import { defineSource, type StreamContext } from "../source.ts"
import {
  PROJECTS_SOURCES,
  projectGlobalColumns,
  projectListColumns,
  projectProofColumns,
  projectRevisionColumns,
  projectRevisionDetail,
  projectCapacityColumns,
  type ProjectProofsFilter,
  type ProjectCapacityFilter,
  type ProjectRevisionsFilter,
  type ProjectsFilter,
} from "./projects-ref.ts"
import { DELEGATED_CAPACITY_STATUS_TABLE } from "../../runner/capacity/status.ts"
import { isAbsolute } from "node:path"
import { physicalWorkspaceKey } from "../../runner/plan-workspace/binding.ts"
import type { Database } from "bun:sqlite"

/**
 * Registered projects in registry order (`created_at`, `key`), each with whether one of its
 * checkouts has a live core: its stored canonical checkouts matched against `project_presence`
 * (a handful of rows; the old read resolved every path with `realpathSync` per poll).
 */
const LIST = `(SELECT o.id AS id, o.key AS key, o.code AS code, o.name AS name,
    o.created_at AS created_at, o.checkouts AS checkouts,
    EXISTS(SELECT 1 FROM json_each(o.canonical_checkouts) c
      JOIN project_presence p ON p.canonical=c.value) AS loaded,
    o.paused AS paused, o.pause_reason AS pause_reason, o.pause_by AS pause_by,
    o.pause_at AS pause_at, o.architect_contact AS architect_contact,
    o.architect_contact_reason AS architect_contact_reason, o.settings AS settings,
    o.profile_state AS profile_state, o.profile_revision AS profile_revision
  FROM project_overview o) AS projects_list`

function validateCapacityFilter(input: ProjectCapacityFilter) {
  if (!input.sessionID) throw new Error("Capacity Settings scope is unavailable")
  validateCapacityRootFilter(input)
  validateGlobalCapacityFilter(input)
}

function validateCapacityRootFilter(input: ProjectCapacityFilter) {
  if (input.rootKey && (!input.projectKey || !isAbsolute(input.rootKey)))
    throw new Error("A capacity root filter needs a project key and an absolute root path.")
  if (input.rootKey && input.scopeKind && input.scopeKind !== "root")
    throw new Error("A root path can only be used with the root capacity scope.")
}

function validateGlobalCapacityFilter(input: ProjectCapacityFilter) {
  if (input.scopeKind === "global" && (input.projectKey || input.rootKey))
    throw new Error("A global capacity filter cannot select a project or root.")
}

export const projectsListSource = defineSource({
  name: PROJECTS_SOURCES.list,
  table: LIST,
  tables: ["project_overview", "project_presence"],
  key: ["id"],
  orders: {
    registry: [
      { column: "created_at", direction: "asc" },
      { column: "key", direction: "asc" },
      { column: "id", direction: "asc" },
    ],
  },
  filter: (_input: ProjectsFilter) => ({ where: "1=1", params: [] }),
  columns: projectListColumns,
  count: { exact: "scan" },
})

export const projectsGlobalSource = defineSource({
  name: PROJECTS_SOURCES.global,
  table: "project_global",
  key: ["id"],
  orders: { key: [{ column: "id", direction: "asc" }] },
  filter: (_input: ProjectsFilter) => ({ where: "1=1", params: [] }),
  columns: projectGlobalColumns,
  count: { exact: "scan" },
})

/** Effective global, project and plan-home capacity with durable active/queued usage. */
export const projectsCapacitySource = defineSource({
  name: PROJECTS_SOURCES.capacity,
  table: DELEGATED_CAPACITY_STATUS_TABLE,
  tables: [
    "delegated_agent_admissions",
    "lazers_settings",
    "lazers_projects",
    "lazers_project_paths",
    "runner_attempts",
    "runner_plans",
  ],
  key: ["scope_id"],
  orders: {
    scope: [
      { column: "scope_kind", direction: "asc" },
      { column: "project_key", direction: "asc" },
      { column: "root_key", direction: "asc" },
      { column: "scope_id", direction: "asc" },
    ],
  },
  async authorize(input: ProjectCapacityFilter, context) {
    validateCapacityFilter(input)
    if (!context.assertAction) throw new Error("Capacity Settings scope is unavailable")

    const rootKey = input.rootKey ? physicalWorkspaceKey(input.rootKey) : undefined
    const filter = rootKey ? { ...input, rootKey } : input
    const resources = capacityReadResources(filter, context)
    await context.assertAction(input.sessionID, "lz-project-capacity-read", resources)
    return filter
  },
  filter(input: ProjectCapacityFilter) {
    const clauses: string[] = []
    const params: (string | number | null)[] = []
    if (input.scopeKind) {
      clauses.push("scope_kind=?")
      params.push(input.scopeKind)
    }
    if (input.projectKey) {
      clauses.push("project_key=?")
      params.push(input.projectKey)
    }
    if (input.rootKey) {
      clauses.push("root_key=?")
      params.push(input.rootKey)
    }
    return { where: clauses.length ? clauses.join(" AND ") : "1=1", params }
  },
  columns: projectCapacityColumns,
})

function registeredProject(db: Database, projectKey: string) {
  return db.query("SELECT 1 AS present FROM lazers_projects WHERE key=?").get(projectKey)
}

function registeredProjectPaths(db: Database, projectKey?: string) {
  return db
    .query<{ path: string }, [string | null, string | null]>(
      `SELECT path FROM lazers_project_paths
       WHERE (? IS NULL OR key=?) ORDER BY key,path`,
    )
    .all(projectKey ?? null, projectKey ?? null)
    .map((row) => row.path)
}

function visibleCapacityRoots(db: Database, projectKey?: string) {
  return db
    .query<{ root_key: string }, [string | null, string | null]>(
      `SELECT DISTINCT root_key FROM ${DELEGATED_CAPACITY_STATUS_TABLE}
       WHERE scope_kind='root' AND root_key IS NOT NULL
         AND (? IS NULL OR project_key=?) ORDER BY root_key`,
    )
    .all(projectKey ?? null, projectKey ?? null)
    .map((row) => row.root_key)
}

function selectedCapacityResources(
  input: ProjectCapacityFilter,
  projectPaths: string[],
  roots: string[],
) {
  const resources = new Set<string>()
  if (!input.projectKey && !input.scopeKind) resources.add("*")
  addProjectCapacityResources(resources, input.scopeKind, projectPaths)
  addRootCapacityResources(resources, input.scopeKind, roots)
  if (resources.size === 0) throw new Error("Capacity Settings scope is unavailable")
  return [...resources]
}

function addProjectCapacityResources(
  resources: Set<string>,
  scopeKind: ProjectCapacityFilter["scopeKind"],
  projectPaths: string[],
) {
  if (!scopeKind || scopeKind === "project") for (const path of projectPaths) resources.add(path)
}

function addRootCapacityResources(
  resources: Set<string>,
  scopeKind: ProjectCapacityFilter["scopeKind"],
  roots: string[],
) {
  if (!scopeKind || scopeKind === "root") for (const root of roots) resources.add(root)
}

function capacityReadResourcesForProject(db: Database, input: ProjectCapacityFilter) {
  if (input.projectKey && !registeredProject(db, input.projectKey))
    throw new Error("Capacity Settings project is unavailable")
  if (input.scopeKind === "global") return ["*"]
  if (input.rootKey) return [input.rootKey]
  const projectPaths = registeredProjectPaths(db, input.projectKey)
  if (input.projectKey && projectPaths.length === 0)
    throw new Error("Capacity Settings project is unavailable")
  return selectedCapacityResources(input, projectPaths, visibleCapacityRoots(db, input.projectKey))
}

function capacityReadResources(input: ProjectCapacityFilter, context: StreamContext) {
  if (!context.read) throw new Error("Capacity Settings scope is unavailable")
  if (input.scopeKind !== undefined && !["global", "project", "root"].includes(input.scopeKind))
    throw new Error("Capacity Settings scope is unavailable")
  return context.read((db) => capacityReadResourcesForProject(db, input))
}

/**
 * A project's profile revisions, newest first, through `lazers_profile_revisions_key`. The
 * Verification group reads the active one (`window: 1` adds the profile document) and the earlier
 * ones as a list.
 */
export const projectRevisionsSource = defineSource({
  name: PROJECTS_SOURCES.revisions,
  table: "lazers_profile_revisions",
  key: ["id"],
  orders: {
    newest: [
      { column: "revision", direction: "desc" },
      { column: "id", direction: "desc" },
    ],
  },
  filter: (input: ProjectRevisionsFilter) =>
    input.state
      ? { where: "project_key = ? AND state = ?", params: [input.key, input.state] }
      : { where: "project_key = ?", params: [input.key] },
  columns: projectRevisionColumns,
  detail: projectRevisionDetail,
  count: { exact: "scan" },
})

/** One revision's proofs in the order they were recorded (the table's primary key index). */
const PROOFS = `(SELECT rowid AS ord, revision_id, command_key, command, effective_command, outcome,
    exit_code, timed_out, duration_ms, reason, stdout_tail, stderr_tail, tool_version, ran_at
  FROM lazers_profile_proofs) AS project_proofs`

export const projectProofsSource = defineSource({
  name: PROJECTS_SOURCES.proofs,
  table: PROOFS,
  tables: ["lazers_profile_proofs"],
  key: ["ord"],
  orders: { recorded: [{ column: "ord", direction: "asc" }] },
  filter: (input: ProjectProofsFilter) => ({
    where: "project_proofs.revision_id = ?",
    params: [input.revisionID],
  }),
  columns: projectProofColumns,
  count: { exact: "scan" },
})

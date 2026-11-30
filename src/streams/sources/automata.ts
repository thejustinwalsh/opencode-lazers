import { defineSource, type StreamContext } from "../source.ts"
import {
  AUTOMATA_SOURCES,
  automataArtifactColumns,
  automataContentColumns,
  automataFileColumns,
  automataDetailCold,
  automataLinkColumns,
  automataListColumns,
  automataRevisionCold,
  automataRevisionColumns,
  automataRunCold,
  automataRunColumns,
  type AutomataArtifactsFilter,
  type AutomataContentFilter,
  type AutomataFilesFilter,
  type AutomataLinksFilter,
  type AutomataListFilter,
  type AutomataRevisionsFilter,
  type AutomataRunsFilter,
} from "./automata-ref.ts"

/** The caller reads this project through an eligible session; the project is the service's own. */
async function ownProject<F extends { sessionID: string; projectDirectory?: string }>(
  input: F,
  context: StreamContext,
): Promise<F> {
  await context.assertRead(input.sessionID)
  return { ...input, projectDirectory: context.projectDirectory }
}

const REFERENCE = (task: string, project: string) =>
  `(SELECT t.reference FROM task_references t WHERE t.project_directory=${project} AND t.task_id=${task})`

/** The newest run of each Automata comes from the `(automata_id, seq)` index, one seek per row. */
defineSource({
  name: AUTOMATA_SOURCES.list,
  table: `(SELECT a.id AS id, a.project_directory AS project_directory, a.name AS name, a.kind AS kind,
      a.state AS state, a.revision AS revision, a.schedule_json AS schedule, a.timezone AS timezone,
      a.next_due_at AS next_due_at, r.state AS run_state, r.attention AS run_attention,
      COALESCE(r.started_at, r.created_at) AS run_at, r.ended_at AS run_ended_at,
      c.config_json AS config, a.updated_at AS updated_at,
      ${REFERENCE("json_extract(c.config_json,'$.taskID')", "a.project_directory")} AS task_reference
    FROM automata a
    JOIN automata_revisions c ON c.automata_id=a.id AND c.revision=a.revision
    LEFT JOIN automata_runs r ON r.seq=(SELECT n.seq FROM automata_runs n
      WHERE n.automata_id=a.id AND n.state<>'skipped' ORDER BY n.seq DESC LIMIT 1)) AS automata_list`,
  tables: ["automata", "automata_revisions", "automata_runs", "task_references"],
  key: ["id"],
  orders: {
    name: [
      { column: "name", direction: "asc" },
      { column: "id", direction: "asc" },
    ],
  },
  authorize: ownProject<AutomataListFilter>,
  filter(input: AutomataListFilter) {
    return {
      where: `project_directory=?${input.id ? " AND id=?" : ` AND state${input.archived ? "=" : "<>"}'archived'`}`,
      params: [input.projectDirectory ?? "", ...(input.id ? [input.id] : [])],
    }
  },
  columns: automataListColumns,
  detail: automataDetailCold,
})

const LINKED = (kind: string) =>
  `(SELECT COUNT(*) FROM automata_links k WHERE k.run_id=r.id AND k.kind='${kind}')`

/** An Automata's runs, newest first, through `automata_runs_history`. */
defineSource({
  name: AUTOMATA_SOURCES.runs,
  table: `(SELECT r.seq AS seq, r.id AS id, r.automata_id AS automata_id,
      r.project_directory AS project_directory, r.trigger AS trigger, r.state AS state,
      r.due_at AS due_at, r.missed AS missed, r.attention AS attention, r.error AS error,
      r.session_id AS session_id, r.directory AS directory,
      r.requested_model_json AS requested_model, r.model_json AS model,
      r.created_at AS created_at, r.started_at AS started_at, r.ended_at AS ended_at,
      r.tokens_in AS tokens_in, r.tokens_out AS tokens_out, r.tokens_cache_read AS tokens_cache_read,
      l.directory AS location_directory, l.state AS location_state, l.reason AS location_reason,
      ${LINKED("plan")} AS plans, ${LINKED("task")} AS tasks,
      (SELECT COUNT(*) FROM automata_artifact_revisions x WHERE x.run_id=r.id) AS artifacts,
      r.result AS result, r.input AS input, json_extract(c.config_json,'$.prompt') AS prompt
    FROM automata_runs r
    JOIN automata_revisions c ON c.automata_id=r.automata_id AND c.revision=r.revision
    LEFT JOIN automata_locations l ON l.run_id=r.id) AS automata_history`,
  tables: [
    "automata_runs",
    "automata_revisions",
    "automata_locations",
    "automata_links",
    "automata_artifact_revisions",
  ],
  key: ["seq"],
  orders: { newest: [{ column: "seq", direction: "desc" }] },
  authorize: ownProject<AutomataRunsFilter>,
  filter(input: AutomataRunsFilter) {
    return {
      where: `project_directory=? AND automata_id=?${input.runID ? " AND id=?" : ""}`,
      params: [
        input.projectDirectory ?? "",
        input.automataID,
        ...(input.runID ? [input.runID] : []),
      ],
    }
  },
  columns: automataRunColumns,
  detail: automataRunCold,
})

/**
 * What a run produced, artifact revisions included (their keys are negative). Labels, states and the
 * project that owns each are the owning tables' own, read by key: an Architect in another repository
 * produces that repository's plans and tasks.
 */
const CASE = (values: Record<string, string>) =>
  `CASE k.kind ${Object.entries(values)
    .map(([kind, sql]) => `WHEN '${kind}' THEN (${sql})`)
    .join(" ")} END`
defineSource({
  name: AUTOMATA_SOURCES.links,
  table: `(SELECT k.seq AS seq, k.run_id AS run_id, r.project_directory AS project_directory,
      k.kind AS kind, k.target_id AS target_id,
      ${CASE({
        task: "SELECT t.reference || '  ' || t.title FROM task_schedule t WHERE t.task_id=k.target_id",
        plan: "SELECT p.title FROM task_schedule_plans p WHERE p.plan_id=k.target_id",
        planning: "SELECT d.title FROM planning_plannings d WHERE d.id=k.target_id",
      })} AS label,
      ${CASE({
        task: "SELECT t.bucket FROM task_schedule t WHERE t.task_id=k.target_id",
        plan: "SELECT p.state FROM runner_plans p WHERE p.id=k.target_id",
        planning: "SELECT d.state FROM planning_plannings d WHERE d.id=k.target_id",
      })} AS state,
      COALESCE(${CASE({
        task: "SELECT t.project_directory FROM tasks t WHERE t.id=k.target_id",
        plan: "SELECT p.project_directory FROM runner_plans p WHERE p.id=k.target_id",
        planning: "SELECT d.project_directory FROM planning_plannings d WHERE d.id=k.target_id",
      })}, r.project_directory) AS owner_directory,
      ${CASE({
        session: "SELECT k.target_id",
        task: "SELECT json_extract(t.body,'$.provenance.sessionID') FROM tasks t WHERE t.id=k.target_id",
        plan: "SELECT p.owner FROM runner_plans p WHERE p.id=k.target_id",
        planning: "SELECT d.session_id FROM planning_plannings d WHERE d.id=k.target_id",
      })} AS owner_session,
      ${CASE({
        task: "SELECT k.target_id",
        plan: "SELECT n.task_id FROM runner_nodes n WHERE n.plan_id=k.target_id ORDER BY n.ordinal LIMIT 1",
      })} AS task_id
    FROM automata_links k JOIN automata_runs r ON r.id=k.run_id
    UNION ALL
    SELECT -v.seq, v.run_id, a.project_directory, 'artifact', a.id, a.name, 'r' || v.revision,
      a.project_directory, v.session_id, NULL
    FROM automata_artifact_revisions v JOIN automata_artifacts a ON a.id=v.artifact_id)
    AS automata_linked`,
  tables: [
    "automata_artifacts",
    "automata_artifact_revisions",
    "automata_links",
    "automata_runs",
    "tasks",
    "task_schedule",
    "task_schedule_plans",
    "runner_plans",
    "runner_nodes",
    "planning_plannings",
  ],
  key: ["seq"],
  orders: { created: [{ column: "seq", direction: "asc" }] },
  authorize: ownProject<AutomataLinksFilter>,
  filter: (input: AutomataLinksFilter) => ({
    where: "project_directory=? AND run_id=?",
    params: [input.projectDirectory ?? "", input.runID],
  }),
  columns: automataLinkColumns,
})

defineSource({
  name: AUTOMATA_SOURCES.artifacts,
  table: `(SELECT a.seq AS seq, a.id AS id, a.automata_id AS automata_id,
      a.project_directory AS project_directory, a.name AS name, a.media_type AS media_type,
      a.revision AS revision, a.bytes AS bytes, a.task_id AS task_id, a.run_id AS run_id,
      a.updated_at AS updated_at,
      ${REFERENCE("a.task_id", "a.project_directory")} AS task_reference
    FROM automata_artifacts a) AS automata_artifact_list`,
  tables: ["automata_artifacts", "task_references"],
  key: ["seq"],
  orders: { created: [{ column: "seq", direction: "asc" }] },
  authorize: ownProject<AutomataArtifactsFilter>,
  filter: (input: AutomataArtifactsFilter) => ({
    where: "project_directory=? AND automata_id=?",
    params: [input.projectDirectory ?? "", input.automataID],
  }),
  columns: automataArtifactColumns,
})

/** An artifact's revisions, newest first. A text one read alone carries its text. */
defineSource({
  name: AUTOMATA_SOURCES.revisions,
  table: `(SELECT v.seq AS seq, v.artifact_id AS artifact_id, a.project_directory AS project_directory,
      v.revision AS revision, v.run_id AS run_id, v.note AS note, a.media_type AS media_type,
      length(v.content) AS bytes, v.created_at AS created_at,
      CASE WHEN a.media_type LIKE 'text/%'
        OR a.media_type IN ('application/json','application/yaml','image/svg+xml')
        THEN CAST(v.content AS TEXT) END AS text
    FROM automata_artifact_revisions v JOIN automata_artifacts a ON a.id=v.artifact_id)
    AS automata_artifact_history`,
  tables: ["automata_artifact_revisions", "automata_artifacts"],
  key: ["seq"],
  orders: { newest: [{ column: "seq", direction: "desc" }] },
  authorize: ownProject<AutomataRevisionsFilter>,
  filter: (input: AutomataRevisionsFilter) => ({
    where: `project_directory=? AND artifact_id=?${input.revision ? " AND revision=?" : ""}`,
    params: [
      input.projectDirectory ?? "",
      input.artifactID,
      ...(input.revision ? [input.revision] : []),
    ],
  }),
  columns: automataRevisionColumns,
  detail: automataRevisionCold,
})

/** The bytes of one revision, whatever its type. */
defineSource({
  name: AUTOMATA_SOURCES.content,
  table: `(SELECT v.seq AS seq, v.artifact_id AS artifact_id, v.revision AS revision,
      a.project_directory AS project_directory, a.name AS name, a.media_type AS media_type,
      hex(v.content) AS hex
    FROM automata_artifact_revisions v JOIN automata_artifacts a ON a.id=v.artifact_id)
    AS automata_artifact_content`,
  tables: ["automata_artifact_revisions", "automata_artifacts"],
  key: ["seq"],
  orders: { key: [{ column: "seq", direction: "asc" }] },
  authorize: ownProject<AutomataContentFilter>,
  filter: (input: AutomataContentFilter) => ({
    where: "project_directory=? AND artifact_id=? AND revision=?",
    params: [input.projectDirectory ?? "", input.artifactID, input.revision],
  }),
  columns: automataContentColumns,
})

/** The files that keep a run's folder, a page at a time. */
defineSource({
  name: AUTOMATA_SOURCES.files,
  table: `(SELECT f.seq AS seq, f.run_id AS run_id, f.path AS path,
      l.project_directory AS project_directory
    FROM automata_location_files f JOIN automata_locations l ON l.run_id=f.run_id)
    AS automata_folder_files`,
  tables: ["automata_location_files", "automata_locations"],
  key: ["seq"],
  orders: { found: [{ column: "seq", direction: "asc" }] },
  authorize: ownProject<AutomataFilesFilter>,
  filter: (input: AutomataFilesFilter) => ({
    where: "project_directory=? AND run_id=?",
    params: [input.projectDirectory ?? "", input.runID],
  }),
  columns: automataFileColumns,
})

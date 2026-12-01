import type { Columns } from "../frame.ts"
import { sourceRef } from "../source.ts"

/**
 * The Automata panel's sources: names, columns and filters for the GUI. The service sets the
 * project and checks the caller's session, whatever the filter says.
 */
export const AUTOMATA_SOURCES = {
  list: "automata.list",
  runs: "automata.runs",
  links: "automata.links",
  artifacts: "automata.artifacts",
  revisions: "automata.artifactRevisions",
  content: "automata.artifactContent",
  files: "automata.locationFiles",
} as const

type Scoped = {
  sessionID?: string
  projectDirectory?: string
  projectDirectories?: readonly string[]
}
export type AutomataListFilter = Scoped & { archived?: boolean; id?: string }
export type AutomataRunsFilter = Scoped & { automataID: string; runID?: string }
export type AutomataLinksFilter = Scoped & { runID: string }
export type AutomataArtifactsFilter = Scoped & { automataID: string }
/** A revision's pieces in order, from one of them on. */
export type AutomataContentFilter = Scoped & {
  artifactID: string
  revision: number
  from?: number
}
export type AutomataFilesFilter = Scoped & { runID: string }
export type AutomataRevisionsFilter = Scoped & { artifactID: string; revision?: number }

/** One row per Automata with its newest run; the detail row adds the current configuration. */
export const automataListColumns = {
  id: "text",
  project_directory: "text",
  name: "text",
  kind: "text",
  state: "text",
  revision: "int",
  schedule: "json",
  timezone: "text",
  next_due_at: "int",
  run_state: "text",
  run_attention: "text",
  run_at: "int",
  run_ended_at: "int",
} as const satisfies Columns
export const automataDetailCold = {
  config: "json",
  task_reference: "text",
  updated_at: "int",
} as const satisfies Columns

export const automataRunColumns = {
  seq: "int",
  id: "text",
  project_directory: "text",
  trigger: "text",
  state: "text",
  due_at: "int",
  missed: "int",
  attention: "text",
  error: "text",
  session_id: "text",
  directory: "text",
  requested_model: "json",
  model: "json",
  created_at: "int",
  started_at: "int",
  ended_at: "int",
  tokens_in: "int",
  tokens_out: "int",
  tokens_cache_read: "int",
  /** The run's own folder, when it has one. */
  location_directory: "text",
  location_state: "text",
  location_reason: "text",
  plans: "int",
  tasks: "int",
  artifacts: "int",
} as const satisfies Columns
/** A run read alone (`window` 1) carries its report, input and configured prompt. */
export const automataRunCold = {
  result: "text",
  input: "text",
  prompt: "text",
} as const satisfies Columns

export const automataLinkColumns = {
  seq: "int",
  project_directory: "text",
  kind: "text",
  target_id: "text",
  label: "text",
  state: "text",
  /** The project that owns the target, a session there, and the task that shows it in Tasks. */
  owner_directory: "text",
  owner_session: "text",
  task_id: "text",
} as const satisfies Columns

export const automataArtifactColumns = {
  seq: "int",
  id: "text",
  project_directory: "text",
  name: "text",
  media_type: "text",
  revision: "int",
  bytes: "int",
  task_id: "text",
  task_reference: "text",
  run_id: "text",
  updated_at: "int",
} as const satisfies Columns

export const automataRevisionColumns = {
  seq: "int",
  project_directory: "text",
  revision: "int",
  run_id: "text",
  note: "text",
  media_type: "text",
  bytes: "int",
  created_at: "int",
} as const satisfies Columns

/** One stored piece of a revision's bytes, as hexadecimal text. */
export const automataContentColumns = {
  ord: "int",
  project_directory: "text",
  artifact_id: "text",
  revision: "int",
  hex: "text",
} as const satisfies Columns

export const automataFileColumns = {
  seq: "int",
  project_directory: "text",
  path: "text",
} as const satisfies Columns

export const automataRefs = {
  list: sourceRef<AutomataListFilter, typeof automataListColumns>({
    name: AUTOMATA_SOURCES.list,
    columns: automataListColumns,
    detail: automataDetailCold,
  }),
  runs: sourceRef<AutomataRunsFilter, typeof automataRunColumns>({
    name: AUTOMATA_SOURCES.runs,
    columns: automataRunColumns,
    detail: automataRunCold,
  }),
  links: sourceRef<AutomataLinksFilter, typeof automataLinkColumns>({
    name: AUTOMATA_SOURCES.links,
    columns: automataLinkColumns,
  }),
  artifacts: sourceRef<AutomataArtifactsFilter, typeof automataArtifactColumns>({
    name: AUTOMATA_SOURCES.artifacts,
    columns: automataArtifactColumns,
  }),
  revisions: sourceRef<AutomataRevisionsFilter, typeof automataRevisionColumns>({
    name: AUTOMATA_SOURCES.revisions,
    columns: automataRevisionColumns,
  }),
  content: sourceRef<AutomataContentFilter, typeof automataContentColumns>({
    name: AUTOMATA_SOURCES.content,
    columns: automataContentColumns,
  }),
  files: sourceRef<AutomataFilesFilter, typeof automataFileColumns>({
    name: AUTOMATA_SOURCES.files,
    columns: automataFileColumns,
  }),
}

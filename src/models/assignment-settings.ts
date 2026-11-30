import {
  LAZERS_AGENTS,
  MODEL_ASSIGNMENT_SUBJECTS,
  isAgentSubject,
  modelSubjectLabel,
} from "./agent-ids.ts"
import type { ModelMappingSubject } from "./agent-ids.ts"
import type { ModelSettingsOutput } from "./contract.ts"
import type { ModelMappingRecord, ModelMappingResolution } from "./mapping-schema.ts"
import type { ModelPolicy } from "../runner/schema.ts"

/**
 * The Models assignments as the panel shows them, composed from stored layer rows
 * (`model_assignment_view`, `assignment-view.ts`). Pure and free of server imports, so the GUI and
 * the server build the same `ModelSettingsOutput` from the same rows.
 *
 * ```
 *  rows: shared ─┐
 *        project ├─► per subject: layers {task, project, shared} ─► resolution (task > project > shared)
 *        task ───┘                                               └► agents: host model + LAZERS route
 *        host (one per agent: the model OpenCode resolved for it)
 * ```
 */

const assignmentSubjectLabel = (subject: ModelMappingSubject, kind?: "persona" | "native-agent") =>
  modelSubjectLabel(subject, kind)

/** One layer row: a mapping record (`shared`, `project`, `task`) or an agent's host fact (`host`). */
export type AssignmentLayerRow = {
  layer: string
  subject: string
  subject_kind?: string
  task_id: string
  record: unknown
}

/** What the host said about one agent when it was last read (`agent.get`). */
export type HostAgentFact = {
  /** False when the host did not answer for the agent: nothing is shown for it. */
  reachable: boolean
  /** The host's effective model; null when the agent pins none. */
  model: ModelPolicy | null
  /** The model is the plugin's own default for this agent (the Auditor's). */
  pluginDefault: boolean
}

export type AgentRouteView = NonNullable<ModelSettingsOutput["agents"]>[number]

/** The route an agent is configured to use: this project's, else the shared one (`agentRoute`). */
const lazersRoute = (layers: {
  project: ModelMappingRecord | null
  shared: ModelMappingRecord | null
}) => {
  for (const scope of ["project", "shared"] as const) {
    const record = layers[scope]
    if (record?.route) return { scope, route: record.route }
  }
  return null
}

/**
 * The model native OpenCode resolves for an agent: the host's effective model wins (it is what a
 * session will use); a LAZERS route the host has not applied yet is still the configured model.
 */
export function agentRouteOf(
  agentID: AgentRouteView["agentID"],
  host: HostAgentFact | undefined,
  set: { scope: "project" | "shared"; route: ModelPolicy } | null,
): AgentRouteView {
  const label = modelSubjectLabel(agentID)
  if (!host?.reachable) return { agentID, label, model: null, source: "none" }
  const model = host.model ?? set?.route ?? null
  if (set) return { agentID, label, model, source: set.scope }
  if (!model) return { agentID, label, model: null, source: "none" }
  return { agentID, label, model, source: host.pluginDefault ? "plugin-default" : "native" }
}

/** Task over project over shared; the first layer with a route wins (`ModelMappingResolver`). */
function resolveLayers(
  persona: ModelMappingSubject,
  layers: Record<"task" | "project" | "shared", ModelMappingRecord | null>,
  kind?: "persona" | "native-agent",
): ModelMappingResolution {
  const personaLabel = assignmentSubjectLabel(persona, kind)
  const winner = [layers.task, layers.project, layers.shared].find(
    (layer) => layer !== null && layer.route !== null,
  )
  if (!winner?.route)
    return {
      schemaVersion: 1,
      status: "unassigned",
      persona,
      personaLabel,
      route: null,
      provenance: null,
    }
  return {
    schemaVersion: 1,
    status: "assigned",
    persona,
    personaLabel,
    route: winner.route,
    provenance: { target: winner.target, revision: winner.revision },
  }
}

/** The settings of a project (or one task) from its layer rows, as the `settings` read returned them. */
export function assignmentSettingsOf(
  rows: readonly AssignmentLayerRow[],
  projectDirectory: string,
  taskID: string | null,
  agentID?: string,
): ModelSettingsOutput {
  const record = (layer: string, subject: string, kind: "persona" | "native-agent") => {
    const row = rows.find(
      (entry) =>
        entry.layer === layer &&
        entry.subject === subject &&
        (entry.subject_kind ?? (isAgentSubject(entry.subject) ? "native-agent" : "persona")) ===
          kind &&
        (layer !== "task" || entry.task_id === taskID),
    )
    return row ? (row.record as ModelMappingRecord) : null
  }
  const subjects: { persona: string; kind: "persona" | "native-agent" }[] =
    MODEL_ASSIGNMENT_SUBJECTS.map((persona) => ({
      persona,
      kind: isAgentSubject(persona) ? ("native-agent" as const) : ("persona" as const),
    }))
  if (
    agentID &&
    !subjects.some((subject) => subject.persona === agentID && subject.kind === "native-agent")
  )
    subjects.push({ persona: agentID, kind: "native-agent" })
  const personas = subjects.map(({ persona, kind }) => {
    const layers = {
      task: taskID && kind === "persona" ? record("task", persona, kind) : null,
      project: record("project", persona, kind),
      shared: record("shared", persona, kind),
    }
    return {
      persona,
      ...(kind === "native-agent" && persona === agentID
        ? { subjectKind: "native-agent" as const }
        : {}),
      personaLabel: assignmentSubjectLabel(persona, kind),
      layers,
      resolution: {
        ...resolveLayers(persona, layers, kind),
        ...(kind === "native-agent" && persona === agentID
          ? { subjectKind: "native-agent" as const }
          : {}),
      },
    }
  })
  const ids = LAZERS_AGENTS.map(({ agentID }) => agentID as string)
  if (agentID && !ids.includes(agentID)) ids.push(agentID)
  const agents = ids.map((agentID) => {
    const host = rows.find((entry) => entry.layer === "host" && entry.subject === agentID)
    const layers = personas.find(
      (entry) =>
        entry.persona === agentID &&
        (entry.subjectKind === "native-agent" || isAgentSubject(entry.persona)),
    )!.layers
    return agentRouteOf(agentID, host?.record as HostAgentFact | undefined, lazersRoute(layers))
  })
  return { projectDirectory, taskID, personas, agents }
}

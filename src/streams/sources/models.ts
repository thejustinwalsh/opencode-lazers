import { defineSource, operatorDirectories, type StreamContext } from "../source.ts"
import { MODEL_ASSIGNMENT_SUBJECTS } from "../../models/agent-ids.ts"
import { WorkerPersona } from "../../runner/schema.ts"
import {
  openDecisionViewFor,
  refreshHostAgentsFor,
  releaseDecisionViewFor,
} from "../../models/decision-view-registry.ts"
import { DecisionViewRequestSchema } from "../../models/decision-view-build.ts"
import type { DecisionViewRequest } from "../../models/decision-view-build.ts"
import {
  MODELS_SOURCES,
  modelCandidateColumns,
  modelCandidateDetail,
  modelCatalogColumns,
  modelAssignmentColumns,
  modelBenchmarkColumns,
  modelContributorColumns,
  modelPointColumns,
  modelPricePolicyColumns,
  modelViewColumns,
  modelViewDetail,
  type ModelAssignmentsFilter,
  type ModelBenchmarkFilter,
  type ModelCandidatesFilter,
  type ModelCatalogFilter,
  type ModelContributorsFilter,
  type ModelPricePolicyFilter,
  type ModelPointsFilter,
  type ModelViewFilter,
} from "./models-ref.ts"
import { refreshModelPriceSourcePolicyFor } from "../../models/price-source-projection.ts"
import { projectFilter } from "./project-filter.ts"

/**
 * The Models sources, over stored rows only (`.agents/plans/panel-streams.md`, Panel 3).
 *
 * Scope checks carried over from the replaced RPCs (`src/models/server.ts`): an eligible session of
 * this project and the RPC's own permission (`context.assertAction`), and the project is the
 * service's own directory, whatever the caller sent.
 */
type OperatorView = { projectDirectory: string; viewID: number }

function operatorViews(
  directories: readonly string[],
  request: DecisionViewRequest,
  context: StreamContext,
) {
  if (!context.read) throw new Error("Models scope is unavailable")
  const filterKey = JSON.stringify([
    request.filters.persona,
    request.filters.taskKind,
    request.filters.period.from,
    request.filters.period.to,
    request.basis,
    request.taskID,
  ])
  if (directories.length === 0) return []
  const placeholders = directories.map(() => "?").join(",")
  return context.read((db) =>
    db
      .query<OperatorView, [...string[], string, string, number]>(
        `SELECT project_directory AS projectDirectory, id AS viewID FROM model_decision_views
         WHERE project_directory IN (${placeholders}) AND filter_key=? AND request=?
          ORDER BY project_directory,id LIMIT ?`,
      )
      // The unique (project_directory, filter_key) index allows at most one matching row per
      // registered checkout, so this bound retains every selected project's stored view.
      .all(...directories, filterKey, JSON.stringify(request), directories.length),
  )
}

async function scoped<
  F extends {
    sessionID?: string
    projectDirectory: string
    projectDirectories?: readonly string[]
    viewID?: number
    viewIDs?: readonly OperatorView[]
    view?: unknown
    operatorRead?: boolean
  },
>(input: F, context: StreamContext, action: string): Promise<F> {
  const directories = operatorDirectories(context)
  if (directories) {
    const view = input.view === undefined ? undefined : DecisionViewRequestSchema.parse(input.view)
    const viewIDs = view === undefined ? undefined : operatorViews(directories, view, context)
    const {
      sessionID: _clientSession,
      projectDirectory: _clientDirectory,
      projectDirectories: _clientDirectories,
      view: _clientView,
      viewID: _clientViewID,
      viewIDs: _clientViews,
      operatorRead: _clientOperatorRead,
      ...rest
    } = input
    return {
      ...rest,
      ...(view ? { view } : {}),
      projectDirectory: context.projectDirectory,
      projectDirectories: directories,
      operatorRead: true,
      ...(viewIDs === undefined ? {} : { viewIDs }),
    } as unknown as F
  }
  if (!input.sessionID) throw new Error("Models scope is unavailable")
  if (!context.assertAction) throw new Error("Models scope is unavailable")
  await context.assertAction(input.sessionID, action)
  const {
    projectDirectory: _clientDirectory,
    projectDirectories: _clientDirectories,
    view: _clientView,
    viewID: _clientViewID,
    viewIDs: _clientViews,
    operatorRead: _clientOperatorRead,
    ...rest
  } = input
  return { ...rest, projectDirectory: context.projectDirectory } as unknown as F
}

function viewsFilter(
  input: { viewID?: number; viewIDs?: readonly OperatorView[] },
  viewColumn: string,
  projectColumn: string,
) {
  if (input.viewIDs === undefined) {
    if (input.viewID === undefined) throw new Error("Models view is unavailable")
    return { where: `${viewColumn} = ?`, params: [input.viewID] }
  }
  if (input.viewIDs.length === 0) return { where: "0", params: [] }
  return {
    where: `(${input.viewIDs.map(() => `(${projectColumn}=? AND ${viewColumn}=?)`).join(" OR ")})`,
    params: input.viewIDs.flatMap((view) => [view.projectDirectory, view.viewID]),
  }
}

/**
 * Comparison candidates (`model_candidates`), in the comparison read's order: provider, model,
 * then variant with the model's own entry (NULL) first. Replaces `comparison` pages and the
 * `catalog` RPC's picker list (`lz-read-model-comparison`).
 */
export const modelCandidatesSource = defineSource({
  name: MODELS_SOURCES.candidates,
  table: "model_candidates",
  key: ["id"],
  orders: {
    catalog: [
      { column: "provider_id", direction: "asc" },
      { column: "model_id", direction: "asc" },
      { column: "variant", direction: "asc" },
      { column: "project_directory", direction: "asc" },
      { column: "id", direction: "asc" },
    ],
  },
  authorize(input: ModelCandidatesFilter, context) {
    return scoped(input, context, "lz-read-model-comparison")
  },
  filter(input: ModelCandidatesFilter) {
    const project = projectFilter(input, "model_candidates.project_directory")
    const clauses = [project.clause]
    const params: (string | number)[] = [...project.params]
    if (input.enabled !== undefined) {
      clauses.push("model_candidates.enabled = ?")
      params.push(input.enabled ? 1 : 0)
    }
    if (input.providerID !== undefined) {
      clauses.push("model_candidates.provider_id = ?")
      params.push(input.providerID)
    }
    if (input.modelID !== undefined) {
      clauses.push("model_candidates.model_id = ?")
      params.push(input.modelID)
    }
    return { where: clauses.join(" AND "), params }
  },
  columns: modelCandidateColumns,
  detail: modelCandidateDetail,
})

/**
 * The view-backed sources: `authorize` checks the session, then opens the view of the selection
 * (a point write on the main thread that starts its build) and sets `viewID`; `filter` reads only
 * that view's rows. A view nobody opened for 7 days is dropped, and the next open builds it again.
 */
async function viewScoped<F extends ModelViewFilter>(
  input: F,
  context: StreamContext,
  action: string,
): Promise<F> {
  const view = DecisionViewRequestSchema.parse(input.view)
  const checked = await scoped({ ...input, view }, context, action)
  if (context.operatorScope) return checked
  const viewID = openDecisionViewFor(context.projectDirectory, view)
  return { ...checked, viewID }
}

/** The stream that held the view closed or expired: the view may stop refreshing. */
const viewReleased = (input: ModelViewFilter) => {
  if (input.operatorRead) return
  if (input.viewIDs !== undefined) {
    for (const view of input.viewIDs) releaseDecisionViewFor(view.projectDirectory, view.viewID)
  } else if (input.viewID !== undefined) {
    releaseDecisionViewFor(input.projectDirectory, input.viewID)
  }
}

const viewID = (input: { viewID?: number }) => {
  if (input.viewID === undefined) throw new Error("Models scope is unavailable")
  return input.viewID
}

/** The view row: its building or ready state, counts and, at `window: 1`, the decision context. */
export const modelViewSource = defineSource({
  name: MODELS_SOURCES.view,
  table: "model_decision_views",
  key: ["id"],
  orders: {
    key: [
      { column: "project_directory", direction: "asc" },
      { column: "id", direction: "asc" },
    ],
  },
  authorize(input: ModelViewFilter, context) {
    return viewScoped(input, context, "lz-read-model-decision")
  },
  release: viewReleased,
  filter(input: ModelViewFilter) {
    if (input.viewIDs !== undefined) {
      if (!input.viewIDs.length) return { where: "0", params: [] }
      return {
        where: `(${input.viewIDs.map(() => "(project_directory=? AND id=?)").join(" OR ")})`,
        params: input.viewIDs.flatMap((view) => [view.projectDirectory, view.viewID]),
      }
    }
    return { where: "model_decision_views.id = ?", params: [viewID(input)] }
  },
  columns: modelViewColumns,
  detail: modelViewDetail,
})

/** The "All models" table, best trade-off first (`rankCatalog`). A view holds about 100 rows. */
export const modelCatalogSource = defineSource({
  name: MODELS_SOURCES.catalog,
  table: `(SELECT e.*, v.project_directory AS project_directory FROM model_catalog_entries e
    JOIN model_decision_views v ON v.id=e.view_id) AS model_catalog_entries`,
  tables: ["model_catalog_entries", "model_decision_views"],
  key: ["id"],
  orders: {
    rank: [
      { column: "rank", direction: "asc" },
      { column: "project_directory", direction: "asc" },
      { column: "id", direction: "asc" },
    ],
  },
  count: { exact: "scan" },
  authorize(input: ModelCatalogFilter, context) {
    return viewScoped(input, context, "lz-read-model-comparison")
  },
  release: viewReleased,
  filter(input: ModelCatalogFilter) {
    return viewsFilter(
      input,
      "model_catalog_entries.view_id",
      "model_catalog_entries.project_directory",
    )
  },
  columns: modelCatalogColumns,
})

/** The chart's configurations in the overview's point order, reference-only ones after. */
export const modelPointsSource = defineSource({
  name: MODELS_SOURCES.points,
  table: `(SELECT p.*, v.project_directory AS project_directory FROM model_decision_points p
    JOIN model_decision_views v ON v.id=p.view_id) AS model_decision_points`,
  tables: ["model_decision_points", "model_decision_views"],
  key: ["id"],
  orders: {
    chart: [
      { column: "ord", direction: "asc" },
      { column: "project_directory", direction: "asc" },
      { column: "id", direction: "asc" },
    ],
  },
  count: { exact: "scan" },
  authorize(input: ModelPointsFilter, context) {
    return viewScoped(input, context, "lz-read-model-decision")
  },
  release: viewReleased,
  filter(input: ModelPointsFilter) {
    return viewsFilter(
      input,
      "model_decision_points.view_id",
      "model_decision_points.project_directory",
    )
  },
  columns: modelPointColumns,
})

/** The Benchmark chart's models: scored and priced points first, then the gaps. */
export const modelBenchmarkSource = defineSource({
  name: MODELS_SOURCES.benchmark,
  table: `(SELECT b.*, v.project_directory AS project_directory FROM model_benchmark_points b
    JOIN model_decision_views v ON v.id=b.view_id) AS model_benchmark_points`,
  tables: ["model_benchmark_points", "model_decision_views"],
  key: ["id"],
  orders: {
    chart: [
      { column: "ord", direction: "asc" },
      { column: "project_directory", direction: "asc" },
      { column: "id", direction: "asc" },
    ],
  },
  count: { exact: "scan" },
  authorize(input: ModelBenchmarkFilter, context) {
    return viewScoped(input, context, "lz-read-model-comparison")
  },
  release: viewReleased,
  filter(input: ModelBenchmarkFilter) {
    return viewsFilter(
      input,
      "model_benchmark_points.view_id",
      "model_benchmark_points.project_directory",
    )
  },
  columns: modelBenchmarkColumns,
})

/** One configuration's contributors (the pane), in the inspection's order. */
export const modelContributorsSource = defineSource({
  name: MODELS_SOURCES.contributors,
  table: `(SELECT c.*, v.project_directory AS project_directory FROM model_decision_contributors c
    JOIN model_decision_views v ON v.id=c.view_id) AS model_decision_contributors`,
  tables: ["model_decision_contributors", "model_decision_views"],
  key: ["id"],
  orders: {
    inspection: [
      { column: "ord", direction: "asc" },
      { column: "project_directory", direction: "asc" },
      { column: "id", direction: "asc" },
    ],
  },
  authorize(input: ModelContributorsFilter, context) {
    return viewScoped(input, context, "lz-read-model-decision")
  },
  release: viewReleased,
  filter(input: ModelContributorsFilter) {
    const view = viewsFilter(
      input,
      "model_decision_contributors.view_id",
      "model_decision_contributors.project_directory",
    )
    const clauses = [view.where, "model_decision_contributors.configuration_id = ?"]
    const params: (string | number)[] = [...view.params, input.configurationID]
    if (input.taskID !== undefined) {
      clauses.push("model_decision_contributors.task_id = ?")
      params.push(input.taskID)
    }
    if (input.exceptTaskID !== undefined) {
      clauses.push("model_decision_contributors.task_id <> ?")
      params.push(input.exceptTaskID)
    }
    return { where: clauses.join(" AND "), params }
  },
  columns: modelContributorColumns,
})

/**
 * The Models assignments (`model_assignment_view`): the shared layer, this project's layer and
 * host rows, and the selected task's layer. Replaces the `settings` RPC (`lz-get-model-settings`).
 */
export const modelAssignmentsSource = defineSource({
  name: MODELS_SOURCES.assignments,
  table: "model_assignment_view",
  key: ["id"],
  orders: {
    subject: [
      { column: "subject", direction: "asc" },
      { column: "layer", direction: "asc" },
      { column: "project_directory", direction: "asc" },
      { column: "id", direction: "asc" },
    ],
  },
  count: { exact: "scan" },
  async authorize(input: ModelAssignmentsFilter, context) {
    if (input.agentID !== undefined && (!input.agentID.trim() || input.agentID.length > 200))
      throw new Error("Invalid native agent ID")
    const checked = await scoped(input, context, "lz-get-model-settings")
    if (!context.operatorScope) refreshHostAgentsFor(context.projectDirectory, checked.agentID)
    return checked
  },
  filter(input: ModelAssignmentsFilter) {
    const project = projectFilter(input, "model_assignment_view.project_directory")
    return {
      where: `((model_assignment_view.subject IN (${MODEL_ASSIGNMENT_SUBJECTS.map(() => "?").join(",")})
        AND model_assignment_view.subject_kind = CASE
          WHEN model_assignment_view.subject IN (${WorkerPersona.options.map(() => "?").join(",")})
          THEN 'persona' ELSE 'native-agent' END)
        OR (model_assignment_view.subject = ? AND model_assignment_view.subject_kind = 'native-agent'))
        AND (model_assignment_view.layer = 'shared' OR (${project.clause}
        AND (model_assignment_view.layer IN ('project','host')
          OR (model_assignment_view.layer = 'task' AND model_assignment_view.task_id = ?))))`,
      params: [
        ...MODEL_ASSIGNMENT_SUBJECTS,
        ...WorkerPersona.options,
        input.agentID ?? "",
        ...project.params,
        input.taskID ?? "",
      ],
    }
  },
  columns: modelAssignmentColumns,
})

/** The configured ordered price sources, served only from the producer's stored stream row. */
export const modelPricePolicySource = defineSource({
  name: MODELS_SOURCES.pricePolicy,
  table: "model_price_source_policy",
  key: ["project_directory"],
  orders: {
    project: [{ column: "project_directory", direction: "asc" }],
  },
  count: { exact: "scan" },
  async authorize(input: ModelPricePolicyFilter, context) {
    const checked = await scoped(input, context, "lz-get-model-settings")
    if (!context.operatorScope) await refreshModelPriceSourcePolicyFor(checked.projectDirectory)
    return checked
  },
  filter(input: ModelPricePolicyFilter) {
    const project = projectFilter(input)
    return {
      where: project.clause,
      params: project.params,
    }
  },
  columns: modelPricePolicyColumns,
})

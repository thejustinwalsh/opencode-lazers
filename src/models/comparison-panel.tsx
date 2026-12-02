import { bindPlugin } from "@opencode/plugin/gui"
import type { PanelProps } from "@opencode/plugin/gui"
import { createSignal, Show, type JSX } from "solid-js"
import type { TaskTrajectoryOpener } from "../tasks/panel.tsx"
import { setupAgents } from "../agents/gui/section.tsx"
import { registerModelsPanel } from "./registration.ts"
import { createModelsController } from "./models-controller.ts"
import { createModelsSessionBinding } from "./models-session-binding.ts"
import {
  createDashboardModelsBinding,
  type DashboardModelsOptions,
} from "./models-dashboard-binding.ts"
import type { ModelsController } from "./models-controller.ts"
import { CompareView } from "./compare-view.tsx"
import { AssignmentsView } from "./assignments-view.tsx"
import { Segmented } from "./panel-layout.tsx"
import {
  modelPersonaLabels,
  modelTaskKindLabels,
  modelTaskKinds,
  showTaskChip,
} from "./panel-shared.ts"
import type { ModelsContext, ModelsPreference } from "./panel-shared.ts"
import css from "./comparison-panel.css?inline"

export { modelsStores } from "./panel-shared.ts"

function personaFilterLabel(persona: ModelsPreference["persona"]) {
  if (!persona) return "All personas"
  return persona === "small-refactoring" ? "Refactor" : (modelPersonaLabels[persona] ?? persona)
}

function PanelHeader(props: { ctl: ModelsController; sharedAssignmentsOnly?: boolean }) {
  const ctl = props.ctl
  const {
    Ui,
    changeDecisionFilters,
    clearTaskFilter,
    compareMode,
    prefs,
    pricesAsOf,
    projectLabel,
    selectCompareMode,
    selectTab,
    selectTask,
    selectedTask,
    refreshAll,
    tabKey,
    taskDescription,
    visible,
  } = ctl
  const compare = () => prefs().tab === "compare"
  const tab = (id: "compare" | "assignments", label: string) => (
    <button
      type="button"
      role="tab"
      id={`lazers-models-${id}-tab`}
      aria-selected={prefs().tab === id}
      aria-controls={`lazers-models-${id}-panel`}
      tabIndex={prefs().tab === id ? 0 : -1}
      onClick={() => selectTab(id)}
      onKeyDown={tabKey}
    >
      {label}
    </button>
  )

  return (
    <header
      class="lazers-models-header"
      ref={(element) => {
        ctl.refs.header = element
      }}
    >
      <div class="lazers-models-title-row">
        <h2>Agents</h2>
        <div class="lazers-models-tabs" role="tablist" aria-label="Agents views">
          {tab("compare", "Compare")}
          {tab("assignments", "Assignments")}
        </div>
        <Show
          when={compare()}
          fallback={
            <span
              class="lazers-models-prices"
              title={props.sharedAssignmentsOnly ? undefined : ctl.current()?.project}
            >
              {props.sharedAssignmentsOnly ? "All projects" : projectLabel()}
            </span>
          }
        >
          <Show
            when={visible()?.decisionContext?.projectPricing}
            fallback={
              <Show when={pricesAsOf()}>
                {(label) => (
                  <Ui.Tooltip
                    value={
                      <div>
                        <div>{label().text}</div>
                        <Show when={label().stale}>{(stale) => <div>{stale()}</div>}</Show>
                      </div>
                    }
                  >
                    <span
                      class="lazers-models-prices"
                      data-stale={label().stale ? "" : undefined}
                      tabIndex={0}
                    >
                      Prices {label().timestamp}
                    </span>
                  </Ui.Tooltip>
                )}
              </Show>
            }
          >
            {(projects) => (
              <span
                class="lazers-models-prices"
                title="Observed costs use each checkout’s current price policy. Missing prices are not estimated."
              >
                Per-project prices ·{" "}
                {projects().filter((project) => project.index?.pins.length).length}/
                {projects().length} quoted
              </span>
            )}
          </Show>
        </Show>
        <Show
          when={compare() && compareMode() === "benchmark"}
          fallback={
            <Ui.IconButton
              icon="refresh"
              label="Refresh"
              size="small"
              disabled={!visible() || visible()?.sourceRefresh === "refreshing"}
              busy={visible()?.sourceRefresh === "refreshing"}
              onClick={refreshAll}
            />
          }
        >
          <Ui.Button
            size="small"
            variant="ghost-muted"
            disabled={!visible() || visible()?.sourceRefresh === "refreshing"}
            onClick={refreshAll}
          >
            {visible()?.sourceRefresh === "refreshing" ? "Refreshing…" : "Refresh benchmarks"}
          </Ui.Button>
        </Show>
      </div>
      <Show when={compare()}>
        <div class="lazers-models-controls">
          <div class="lazers-models-filters" role="group" aria-label="Comparison filters">
            <span class="lazers-models-chip">
              <Ui.Menu
                label={personaFilterLabel(visible()?.decisionFilters.persona ?? null)}
                trigger="button"
                icon="chevron-down"
                items={[
                  {
                    label: "All personas",
                    onSelect: () => changeDecisionFilters({ persona: null }),
                  },
                  ...(["ui", "systems", "small-refactoring"] as const).map((persona) => ({
                    label: modelPersonaLabels[persona] ?? persona,
                    onSelect: () => changeDecisionFilters({ persona }),
                  })),
                ]}
              />
            </span>
            <span class="lazers-models-chip">
              <Ui.Menu
                label={
                  visible()?.decisionFilters.taskKind
                    ? modelTaskKindLabels[visible()!.decisionFilters.taskKind!]
                    : "All kinds"
                }
                trigger="button"
                icon="chevron-down"
                items={[
                  {
                    label: "All task kinds",
                    onSelect: () => changeDecisionFilters({ taskKind: null }),
                  },
                  ...modelTaskKinds.map((taskKind) => ({
                    label: modelTaskKindLabels[taskKind],
                    onSelect: () => changeDecisionFilters({ taskKind }),
                  })),
                ]}
              />
            </span>
            <Show when={showTaskChip(prefs(), selectedTask()?.reference) && selectedTask()}>
              {(task) => (
                <span
                  class="lazers-models-chip lazers-models-task-select"
                  role="group"
                  aria-label={taskDescription()}
                  title={taskDescription()}
                >
                  <Ui.Menu
                    label={task().reference}
                    trigger="button"
                    icon="chevron-down"
                    items={(visible()?.tasks ?? []).map((entry) => ({
                      label: `${entry.reference} · ${entry.title || entry.objective} · ${entry.status}`,
                      onSelect: () => selectTask(entry.taskID),
                    }))}
                  />
                  <Ui.IconButton
                    icon="close"
                    label={`Clear task filter ${task().reference}`}
                    size="small"
                    onClick={clearTaskFilter}
                  />
                </span>
              )}
            </Show>
          </div>
          <Segmented
            label="Comparison basis"
            value={compareMode()}
            onChange={selectCompareMode}
            options={[
              { value: "observed", label: "Your runs" },
              { value: "projected", label: "Projected" },
              { value: "benchmark", label: "Benchmark" },
            ]}
          />
        </div>
      </Show>
    </header>
  )
}

function SessionModelPanel(
  props: PanelProps & {
    ctx: ModelsContext
    openTrajectory: TaskTrajectoryOpener
  },
) {
  const ctl = createModelsController({ ctx: props.ctx, binding: createModelsSessionBinding(props) })
  const [editingAgent, setEditingAgent] = createSignal<string>()
  const AgentInstructions = setupAgents(
    props.ctx,
    () => props.session,
    editingAgent,
    (_session, target) =>
      props.openTrajectory(props.session, { ...target, reference: target.taskID }),
  )
  const instructionsOpen = () =>
    Boolean(editingAgent()) && ctl.assignmentNative() && editingAgent() === ctl.assignmentPersona()
  return (
    <ModelsSurface
      ctl={ctl}
      openAgentSettings={(id) => setEditingAgent((previous) => (previous === id ? undefined : id))}
      instructionsOpen={instructionsOpen()}
      agentInstructions={
        <Show when={instructionsOpen()}>
          <AgentInstructions />
        </Show>
      }
    />
  )
}

/** Complete Models UI for a Dashboard host; it supplies explicit scope and stable preferences. */
export function DashboardModelsPanel(
  props: DashboardModelsOptions & {
    ctx: Pick<ModelsContext, "ui" | "layout" | "dialogs">
    sharedAssignmentsOnly?: boolean
  },
) {
  const ctl = createModelsController({
    ctx: props.ctx,
    binding: createDashboardModelsBinding(props),
    sharedAssignmentsOnly: props.sharedAssignmentsOnly,
  })
  return <ModelsSurface ctl={ctl} sharedAssignmentsOnly={props.sharedAssignmentsOnly} />
}

/** The full Models composition; its host supplies a controller and navigation binding. */
function ModelsSurface(props: {
  ctl: ModelsController
  openAgentSettings?: (agentID: string) => void
  agentInstructions?: JSX.Element
  instructionsOpen?: boolean
  sharedAssignmentsOnly?: boolean
}) {
  const { refs, prefs } = props.ctl
  const header = <PanelHeader ctl={props.ctl} sharedAssignmentsOnly={props.sharedAssignmentsOnly} />
  return (
    <div
      class="lazers-models"
      ref={(element) => {
        refs.root = element
      }}
      style={{}}
    >
      <Show
        when={prefs().tab === "assignments"}
        fallback={<CompareView ctl={props.ctl} header={header} />}
      >
        <AssignmentsView
          ctl={props.ctl}
          header={header}
          openAgentSettings={props.openAgentSettings}
          instructionsOpen={props.instructionsOpen}
          agentInstructions={props.agentInstructions}
          sharedOnly={props.sharedAssignmentsOnly}
        />
      </Show>
    </div>
  )
}

export function setupModelsPanel(ctx: ModelsContext, openTrajectory: TaskTrajectoryOpener) {
  const Ui = ctx.ui
  registerModelsPanel(
    ctx,
    css,
    bindPlugin((props: PanelProps) => (
      <SessionModelPanel {...props} ctx={ctx} openTrajectory={openTrajectory} />
    )),
    () => (
      <div class="flex min-w-0 items-center gap-1.5">
        <Ui.Icon name="models" size="small" class="shrink-0" />
        <span>Agents</span>
      </div>
    ),
  )
}

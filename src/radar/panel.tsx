import { Store, bindPlugin, createLatest, createKeyed, usePanel } from "@opencode/plugin/gui"
import type { PanelProps, SetupContext } from "@opencode/plugin/gui"
import { Schema } from "effect"
import { For, Show, createMemo, createSignal, onCleanup } from "solid-js"
import { Streams } from "../streams/contract.ts"
import { rpcStreamsTransport, type StreamsRpc } from "../streams/gui.ts"
import type { HistorySource } from "./history-list.tsx"
import { activeState, machineSupported, observedTransition } from "./projection.ts"
import { nodePickerLabel, planPickerLabel } from "./picker-label.ts"
import { DetailsPane } from "../details-pane.tsx"
import { detailsChange, storedDetails } from "./details-state.ts"
import { flowStateInspector } from "./presentation.ts"
import { createLifecycle, type Lifecycle } from "./radar-streams.ts"
import { statechartLayout } from "./statechart.ts"
import { registerRadarPanel } from "./registration.ts"
import { resolvePanelProject } from "../panel-project.ts"
import { openMonitorStreams, type RadarMonitorData } from "./monitor-streams.ts"
import { RadarMonitorView } from "./monitor-view.tsx"
import type { MonitorScopeChoice } from "./monitor-view.tsx"
import { panelErrorMessage } from "../panel-error.ts"
import { createPanelStatus, PanelStatus } from "../panel-status.tsx"
import { RadarHeader } from "./radar-header.tsx"
import type { RadarScopeChoice, RadarViewChoice } from "./radar-header.tsx"
import { connectionChip } from "./monitor-model.ts"
import { Callout, Disclosure, Identifiers, StatRow } from "../details/index.ts"
import { humanize, transitionName, translateRuntimeWords } from "../trajectory-panel/event-names.ts"
import type { ReviewOpenRequest } from "../code-review/ui/state.ts"
import { openRadarReview } from "./review-navigation.ts"
import {
  RadarViewSchema as View,
  initialRadarView as initial,
  type RadarView,
} from "./view-preferences.ts"
import type { RadarConnection, RadarSurfaceBinding } from "./surface-binding.ts"
import { unwrap } from "solid-js/store"
const ProjectView = Schema.Struct({
  scope: Schema.Literals(["session", "project"]),
  session: View,
  project: View,
})
const initialProject: typeof ProjectView.Type = {
  scope: "session",
  session: initial,
  project: { ...initial, scope: "project" },
}

export const radarStores = {
  radarView: Store.session(
    Schema.Struct({
      projects: Schema.Record(Schema.String, ProjectView),
      diagnostics: Schema.Boolean,
    }),
    { projects: {}, diagnostics: false },
  ),
}
export type RadarContext = SetupContext<{ stores: typeof radarStores }>

function timeLabel(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(value)) return ""
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString()
}

function saveRadarView(
  ctx: RadarContext,
  session: PanelProps["session"],
  key: string,
  change: Partial<typeof initial>,
) {
  if (!key) return
  const store = ctx.stores.radarView(session)
  store.update((draft) => {
    const value = draft.projects[key] ?? initialProject
    const scope = change.scope ?? value.scope
    const nextView = { ...value[scope], ...change, scope }
    draft.projects[key] =
      scope === "session"
        ? { ...value, scope, session: nextView }
        : { ...value, scope, project: nextView }
  })
}

function radarKeyedSource(binding: RadarSurfaceBinding) {
  return () => {
    const value = binding.connection()
    if (!value || !binding.visible() || !binding.ready()) return undefined
    const view = binding.preferences.value()
    const key = JSON.stringify([value.key, view.scope, view.includeUnmanagedSessions])
    return { value, key, view }
  }
}

/** Resolved once for the whole panel, so switching views does not re-resolve the project. */
function createRadarLocation(props: PanelProps) {
  const frame = usePanel()
  const location = createLatest(
    () => {
      if (!frame.visible() || !props.session.location || !props.session.directory) return undefined
      return {
        client: unwrap(props.session.server.client),
        session: props.session.id,
        server: props.session.server.id,
        directory: props.session.directory,
      }
    },
    async (source, signal) => {
      // Path identity from the global project list: location.get boots an unloaded location.
      return {
        ...source,
        ...(await resolvePanelProject(source.client, source.directory, signal, source.session)),
      }
    },
  )
  const current = () => {
    if (!frame.visible() || !props.session.location || !props.session.directory) return undefined
    const value = location.latest
    return value &&
      value.session === props.session.id &&
      value.server === props.session.server.id &&
      unwrap(value.client) === unwrap(props.session.server.client) &&
      value.directory === props.session.directory &&
      !location.loading
      ? value
      : undefined
  }
  return { location, current }
}

type RadarUi = Pick<RadarContext, "ui" | "appearance">

function RadarDiagnosticsPanel(props: {
  ctx: RadarUi
  binding: RadarSurfaceBinding
  /** Back to the Flow overview; this panel is the task lifecycle diagram. */
  onBack: () => void
  onView: (view: RadarViewChoice) => void
}) {
  const ctx = props.ctx
  const Ui = ctx.ui
  const binding = props.binding
  const prefs = (): RadarView => {
    const view = binding.preferences.value()
    return {
      ...initial,
      ...view,
      view: "flow" as const,
      visualScrollLeft: view.visualScrollLeft ?? 0,
      detailScrollLeft: view.detailScrollLeft ?? 0,
    }
  }
  const save = binding.preferences.update
  /** The open lifecycle streams of the shown location and scope; a refresh opens them again. */
  const [read, setLifecycle] = createSignal<Lifecycle>()
  const [reopen, setReopen] = createSignal(0)
  const source = radarKeyedSource(binding)

  createKeyed(
    () => {
      const current = source()
      return current && { ...current, refresh: reopen() }
    },
    ({ value }) => {
      const streams = new AbortController()
      const read = createLifecycle(
        {
          transport: value.transport(streams.signal),
          projectDirectory: value.projectDirectory,
          scope: value.scope,
        },
        () => ({
          planID: prefs().planID,
          taskID: prefs().taskID,
          transition: prefs().selectedTransition,
        }),
      )
      setLifecycle(read)
      onCleanup(() => {
        streams.abort()
        setLifecycle(undefined)
      })
    },
    {
      equals: (left, right) =>
        left.key === right.key && left.value === right.value && left.refresh === right.refresh,
      otherwise: () => setLifecycle(undefined),
    },
  )

  /** The lifecycle once its first frames arrived: plans, and the selected plan's nodes and edges. */
  const view = () => (read()?.loaded() ? read() : undefined)
  const machine = () => read()?.machine
  const plan = () => read()?.plan()
  const node = () => read()?.node()
  const transitions = () => read()?.transitions() ?? []
  const chosenTransition = () =>
    prefs().selectedTransition !== null ? read()?.chosen() : undefined
  const chosenState = () => {
    const currentMachine = machine()
    const currentNode = node()
    if (!currentMachine || !currentNode || prefs().selectedTransition !== null) return undefined
    const stateID = prefs().selectedState ?? activeState(currentNode, currentMachine)
    return stateID ? currentMachine.states.find((state) => state.id === stateID) : undefined
  }
  const missingSelection = () =>
    (prefs().selectedTransition !== null && !chosenTransition()) ||
    (prefs().selectedState !== null && !chosenState())
  const selectedStateID = (stateID: string) =>
    save({
      ...detailsChange(prefs(), "lifecycle", { open: true }),
      selectedTransition: null,
      selectedState: stateID,
      detailScroll: 0,
    })
  const chooseTransition = (transition: NonNullable<ReturnType<typeof chosenTransition>>) => {
    const taskID = (read()?.nodes() ?? []).some((item) => item.taskID === transition.taskID)
      ? transition.taskID
      : prefs().taskID
    save({
      ...detailsChange(prefs(), "lifecycle", { open: true }),
      ...(taskID ? { taskID } : {}),
      selectedTransition: transition.sequence,
      selectedState: null,
      detailScroll: 0,
    })
  }
  const planMissing = () =>
    Boolean(
      prefs().planID &&
      view() &&
      !view()!
        .plans()
        .some((item) => item.id === prefs().planID),
    )
  const taskMissing = () =>
    Boolean(
      prefs().taskID &&
      view()?.plan() &&
      !view()
        ?.nodes()
        .some((item) => item.taskID === prefs().taskID),
    )
  const stale = () => !binding.online()
  const scopeChoice = (): RadarScopeChoice =>
    prefs().scope === "session"
      ? "session"
      : prefs().includeUnmanagedSessions
        ? "project-all"
        : "project"
  const changeScope = (choice: RadarScopeChoice) =>
    save(
      choice === "session"
        ? { scope: "session" }
        : { scope: "project", includeUnmanagedSessions: choice === "project-all" },
    )
  // Streams push every change of their rows, so there is no "as of" time to show: a shown
  // lifecycle is current while the server is connected.
  const failure = () => {
    const error = read()?.error()
    return error
      ? panelErrorMessage(error)
      : binding.error()
        ? panelErrorMessage(binding.error())
        : ""
  }
  const status = createPanelStatus(() => ({
    subject: "Radar",
    hasContent: Boolean(view()),
    loading: !binding.error() && !view(),
    disconnected: !binding.online(),
    ...(failure() ? { error: failure() } : {}),
  }))
  const connection = () =>
    connectionChip(
      !binding.online() || (failure() && !view()) ? "offline" : stale() ? "reconnecting" : "live",
    )
  const refresh = () => setReopen((count) => count + 1)
  const details = () => storedDetails(prefs(), "lifecycle")
  const saveDetails = (change: { open?: boolean; size?: number }) =>
    save(detailsChange(prefs(), "lifecycle", change))
  /** The selected state or transition, on one line; also the collapsed pane. */
  const detailsHeader = () => {
    const transition = chosenTransition()
    if (transition) return <strong>{transitionName(transition.event)}</strong>
    const machineState = chosenState()
    return machineState ? <strong>{humanize(machineState.id)}</strong> : undefined
  }
  const currentPlanTransitions = () => transitions()
  const flowNode = () => node()
  /** The one note about the persisted snapshot: missing, or disagreeing with the task's state. */
  const snapshotNote = () => {
    const value = flowNode()
    if (!value) return undefined
    if (!value.snapshotMatchesState)
      return "The saved machine snapshot disagrees with the task's recorded state, so no current state is highlighted."
    if (value.snapshot === null) return "The saved machine snapshot is unavailable."
    return undefined
  }
  const flowActiveState = () => {
    const currentMachine = machine()
    const currentNode = flowNode()
    return currentMachine && currentNode ? activeState(currentNode, currentMachine) : undefined
  }
  const flowGraph = createMemo(() => {
    const currentMachine = machine()
    const currentNode = flowNode()
    return currentMachine && plan() && currentNode && machineSupported(currentNode, currentMachine)
      ? statechartLayout(currentMachine, currentNode, transitions())
      : undefined
  })
  return (
    <div
      class="lazers-radar lazers-radar-flowpanel"
      data-view="flow"
      data-connection={connection().state}
    >
      <RadarHeader
        ui={Ui}
        view="flow"
        onView={props.onView}
        scope={scopeChoice()}
        sessionScope={binding.connection()?.scope !== undefined}
        onScope={changeScope}
        connection={connection()}
        onRefresh={refresh}
      />
      <DetailsPane
        ui={Ui}
        class="lazers-radar-pane"
        bodyClass="lazers-radar-detail"
        open={details().open}
        size={details().size}
        onOpen={(open) => saveDetails({ open })}
        onSize={(size) => saveDetails({ size })}
        header={detailsHeader()}
        empty="No state selected"
        dimmed={status.dimmed()}
        label="Resize Radar details"
        top={
          <div class="lazers-radar-visual" data-panel-dimmed={status.dimmed()}>
            <button type="button" class="lazers-radar-text-button" onClick={props.onBack}>
              Back to Flow
            </button>
            <PanelStatus ui={Ui} status={status} onRetry={refresh} skeleton="chart" />
            <Show when={prefs().view !== "map" && view()}>
              {(value) => (
                <Show when={value().plans().length > 0}>
                  <div class="lazers-radar-pickers">
                    <span class="lazers-radar-picker">
                      <Ui.Menu
                        label={plan() ? planPickerLabel(plan()!) : "Select plan"}
                        trigger="button"
                        items={value()
                          .plans()
                          .map((item) => ({
                            label: planPickerLabel(item),
                            onSelect: () =>
                              save({
                                planID: item.id,
                                taskID: null,
                                selectedTransition: null,
                                selectedState: null,
                                visualScroll: 0,
                                detailScroll: 0,
                              }),
                          }))}
                      />
                    </span>
                    <Show when={value().nodes().length > 1}>
                      <span class="lazers-radar-picker">
                        <Ui.Menu
                          label={node() ? nodePickerLabel(node()!) : "Select task"}
                          trigger="button"
                          items={value()
                            .nodes()
                            .map((item) => ({
                              label: nodePickerLabel(item),
                              onSelect: () =>
                                save({
                                  taskID: item.taskID,
                                  selectedTransition: null,
                                  selectedState: null,
                                  visualScroll: 0,
                                  detailScroll: 0,
                                }),
                            }))}
                        />
                      </span>
                    </Show>
                  </div>
                </Show>
              )}
            </Show>
            <Show when={prefs().view !== "map"}>
              <Show
                when={view()}
                fallback={
                  <Show when={status.view().kind === "ready"}>
                    <div class="lazers-radar-note">No observation is available.</div>
                  </Show>
                }
              >
                {(value) => (
                  <>
                    <Show
                      when={value().plans().length > 0}
                      fallback={
                        <div class="lazers-radar-note">
                          No recorded runner activity in this scope.
                        </div>
                      }
                    >
                      <Show
                        when={!planMissing()}
                        fallback={
                          <div class="lazers-radar-note">
                            The previously selected plan is no longer available in this scope.
                          </div>
                        }
                      >
                        <Show
                          when={plan()}
                          fallback={<div class="lazers-radar-note">Select a recorded plan.</div>}
                        >
                          <Show
                            when={!taskMissing()}
                            fallback={
                              <div class="lazers-radar-note">
                                The previously selected task is no longer part of this plan.
                              </div>
                            }
                          >
                            <Show
                              when={flowNode() && machineSupported(flowNode()!, value().machine)}
                              fallback={
                                <div class="lazers-radar-note">
                                  {flowNode()
                                    ? `Machine version ${flowNode()!.machineVersion} is unsupported; Flow topology is unavailable.`
                                    : "No task instance is recorded in this plan."}
                                </div>
                              }
                            >
                              <Show when={snapshotNote()}>
                                {(note) => (
                                  <Callout
                                    class="lazers-radar-callout"
                                    iconTone="warning"
                                    icon={<Ui.Icon name="circle-exclamation" size="small" />}
                                    text={note()}
                                  />
                                )}
                              </Show>
                              <Show when={flowGraph()}>
                                {(graph) => (
                                  <>
                                    <svg
                                      class="lazers-radar-statechart"
                                      viewBox={`0 0 ${graph().width} ${graph().height}`}
                                      role="group"
                                      aria-label={`${value().machine.id} ${value().machine.version} state topology`}
                                      preserveAspectRatio="xMidYMin meet"
                                    >
                                      <For each={graph().edges}>
                                        {(edge) => (
                                          <g data-recorded={Boolean(edge.recorded)}>
                                            <path
                                              class="lazers-radar-statechart-edge"
                                              data-recorded={Boolean(edge.recorded)}
                                              d={edge.path}
                                            />
                                            <path
                                              class="lazers-radar-statechart-edge-arrow"
                                              data-recorded={Boolean(edge.recorded)}
                                              d={edge.arrow}
                                            />
                                            <Show
                                              when={
                                                edge.recorded &&
                                                chosenTransition()?.sequence ===
                                                  edge.recorded.sequence
                                              }
                                            >
                                              <text
                                                class="lazers-radar-statechart-edge-label"
                                                data-recorded={Boolean(edge.recorded)}
                                                x={edge.labelX}
                                                y={edge.labelY}
                                                text-anchor={edge.labelAnchor}
                                              >
                                                {edge.event}
                                              </text>
                                            </Show>
                                            <Show when={edge.recorded}>
                                              {(recorded) => (
                                                <path
                                                  class="lazers-radar-statechart-edge-hit"
                                                  d={edge.path}
                                                  role="button"
                                                  tabIndex={0}
                                                  aria-label={`Observed ${recorded().event} from ${recorded().from} to ${recorded().to} at ${timeLabel(recorded().recordedAt)}`}
                                                  aria-pressed={
                                                    chosenTransition()?.sequence ===
                                                    recorded().sequence
                                                  }
                                                  onClick={() => chooseTransition(recorded())}
                                                  onKeyDown={(event) => {
                                                    if (
                                                      event.key === "Enter" ||
                                                      event.key === " "
                                                    ) {
                                                      event.preventDefault()
                                                      chooseTransition(recorded())
                                                    }
                                                  }}
                                                />
                                              )}
                                            </Show>
                                          </g>
                                        )}
                                      </For>
                                      <For each={graph().nodes}>
                                        {(stateNode) => (
                                          <g
                                            class="lazers-radar-statechart-node"
                                            data-active={stateNode.active}
                                            data-selected={chosenState()?.id === stateNode.id}
                                            role="button"
                                            tabIndex={0}
                                            aria-label={`${stateNode.id}${stateNode.active ? ", current state" : ""}${stateNode.initial ? ", initial state" : ""}${stateNode.final ? ", final state" : ""}`}
                                            aria-pressed={chosenState()?.id === stateNode.id}
                                            onClick={() => selectedStateID(stateNode.id)}
                                            onKeyDown={(event) => {
                                              if (event.key === "Enter" || event.key === " ") {
                                                event.preventDefault()
                                                selectedStateID(stateNode.id)
                                              }
                                            }}
                                          >
                                            <rect
                                              x={stateNode.x}
                                              y={stateNode.y - stateNode.height / 2}
                                              width={stateNode.width}
                                              height={stateNode.height}
                                              rx={4}
                                            />
                                            <text
                                              class="lazers-radar-statechart-name"
                                              x={stateNode.x + 10}
                                              y={stateNode.y + 4}
                                            >
                                              {stateNode.id}
                                            </text>
                                            <text
                                              class="lazers-radar-statechart-flag"
                                              x={stateNode.x + stateNode.width - 8}
                                              y={stateNode.y + 3}
                                              text-anchor="end"
                                            >
                                              {[
                                                stateNode.initial ? "Initial" : "",
                                                stateNode.final ? "Final" : "",
                                                stateNode.active ? "Current" : "",
                                              ]
                                                .filter(Boolean)
                                                .join(" · ")}
                                            </text>
                                          </g>
                                        )}
                                      </For>
                                    </svg>
                                    <details class="lazers-radar-statechart-accessible">
                                      <summary>State and transition list</summary>
                                      <ol>
                                        <For each={value().machine.states}>
                                          {(machineState) => (
                                            <li>
                                              <button
                                                type="button"
                                                aria-pressed={chosenState()?.id === machineState.id}
                                                onClick={() => selectedStateID(machineState.id)}
                                              >
                                                {machineState.id}
                                                {value().machine.initialState === machineState.id
                                                  ? " · Initial"
                                                  : ""}
                                                {machineState.type === "final" ? " · Final" : ""}
                                                {flowActiveState() === machineState.id
                                                  ? " · Current"
                                                  : ""}
                                              </button>
                                              <ul>
                                                <For each={machineState.transitions}>
                                                  {(transition) => {
                                                    const recorded = observedTransition(
                                                      currentPlanTransitions(),
                                                      flowNode()!,
                                                      transition,
                                                      machineState.id,
                                                    )
                                                    return (
                                                      <li>
                                                        {transition.event} → {transition.target}
                                                        {recorded
                                                          ? " · Observed"
                                                          : " · Defined, not observed"}
                                                      </li>
                                                    )
                                                  }}
                                                </For>
                                              </ul>
                                            </li>
                                          )}
                                        </For>
                                      </ol>
                                    </details>
                                  </>
                                )}
                              </Show>
                            </Show>
                          </Show>
                        </Show>
                      </Show>
                    </Show>
                  </>
                )}
              </Show>
            </Show>
          </div>
        }
      >
        <Show
          when={chosenTransition() || chosenState() || missingSelection()}
          fallback={
            <p class="lazers-radar-note">Select a state or a recorded transition in the diagram.</p>
          }
        >
          <>
            <Show when={prefs().view !== "map"}>
              <Show
                when={chosenTransition() || chosenState()}
                fallback={
                  <div class="lazers-radar-note">
                    The selected record is no longer available in this observation.
                  </div>
                }
              >
                <Show when={chosenTransition()}>
                  {(transition) => (
                    <>
                      <StatRow
                        stats={[
                          {
                            label: "From",
                            value: transition().from ? humanize(transition().from!) : undefined,
                          },
                          {
                            label: "To",
                            value: transition().to ? humanize(transition().to!) : undefined,
                          },
                          {
                            label: "Recorded",
                            value: timeLabel(transition().recordedAt) || undefined,
                          },
                          {
                            label: "Kind",
                            value: transition().kind ? humanize(transition().kind) : undefined,
                          },
                        ]}
                      />
                      <Show when={transition().reason}>
                        {(reason) => <p>{translateRuntimeWords(reason())}</p>}
                      </Show>
                      <Disclosure label="Identifiers">
                        <Identifiers
                          items={[
                            { label: "Event", value: transition().event },
                            { label: "Sequence", value: String(transition().sequence) },
                            { label: "Task", value: transition().taskID ?? undefined },
                            { label: "Attempt", value: transition().attemptID ?? undefined },
                          ]}
                        />
                      </Disclosure>
                    </>
                  )}
                </Show>
                <Show when={chosenState()}>
                  {(machineState) => {
                    const inspector = flowStateInspector(flowNode, machine, () => machineState().id)
                    return (
                      <>
                        <StatRow
                          stats={[
                            { label: "Type", value: humanize(machineState().type) },
                            { label: "Machine", value: inspector().machine },
                            ...(inspector().current === "Yes"
                              ? [
                                  {
                                    label: "Status",
                                    note: { text: "current", tone: "interactive" as const },
                                  },
                                ]
                              : inspector().initial === "Yes"
                                ? [
                                    {
                                      label: "Status",
                                      note: { text: "initial", tone: "neutral" as const },
                                    },
                                  ]
                                : []),
                          ]}
                        />
                        <Show when={inspector().matchesRecordedState && inspector().reason}>
                          {(reason) => <p>{translateRuntimeWords(reason())}</p>}
                        </Show>
                        <Disclosure label="Identifiers">
                          <Identifiers
                            items={[
                              { label: "State", value: machineState().id },
                              { label: "Task", value: inspector().taskID },
                            ]}
                          />
                        </Disclosure>
                      </>
                    )
                  }}
                </Show>
              </Show>
            </Show>
          </>
        </Show>
      </DetailsPane>
    </div>
  )
}

function emptyRadarMonitorData(key = ""): RadarMonitorData {
  return {
    key,
    loading: true,
    stale: true,
    error: "",
    connection: "connecting",
    selectedSessionID: null,
  }
}

/** Host navigation the Radar inspector can offer; each target is optional. */
export type RadarNavigation = {
  openTask?: (
    session: PanelProps["session"],
    target: { taskID: string; projectID: string; projectDirectory: string },
  ) => void
  openTrajectory?: (
    session: PanelProps["session"],
    target: { taskID: string; reference: string; projectID: string; projectDirectory: string },
  ) => void
  openReview?: (session: PanelProps["session"], target: ReviewOpenRequest) => void
}

function RadarLiveMonitorPanel(props: {
  ctx: RadarUi
  binding: RadarSurfaceBinding
  flowOnly?: boolean
  view: "monitor" | "map" | "flow"
  onView: (view: RadarViewChoice | "lifecycle") => void
}) {
  const ctx = props.ctx
  const binding = props.binding
  const [monitor, setMonitor] = createSignal<() => RadarMonitorData>()
  /** The session the person picked; kept while the stream still lists it. */
  const [chosen, setChosen] = createSignal<string | null>(null)
  const current = binding.connection
  const prefs = binding.preferences.value
  const save = binding.preferences.update

  // Every Monitor read is a stream of the project's service, one set per viewed location.
  const [historySource, setHistorySource] = createSignal<HistorySource>()
  const keyedSource = radarKeyedSource(binding)
  createKeyed(
    keyedSource,
    ({ value, key, view }) => {
      const streams = new AbortController()
      const transport = value.transport(streams.signal)
      setHistorySource({ transport, projectDirectory: value.projectDirectory, scope: value.scope })
      setChosen(view.monitorSessionID ?? null)
      // Their own owner: every stream closes when this key changes or the panel closes.
      const opened = openMonitorStreams({
        key,
        transport,
        projectDirectory: value.projectDirectory,
        scope: value.scope,
        allProjects: value.allProjects,
        includeUnmanagedSessions: view.includeUnmanagedSessions,
        online: binding.online,
      })
      setMonitor(() => opened.data)
      onCleanup(() => {
        opened.dispose()
        streams.abort()
        setHistorySource(undefined)
        setMonitor(undefined)
      })
    },
    {
      equals: (left, right) => left.key === right.key && left.value === right.value,
      otherwise: () => setMonitor(undefined),
    },
  )

  const stateData = (): RadarMonitorData => {
    const data = monitor()?.() ?? emptyRadarMonitorData()
    const picked = chosen()
    const sessions = data.live?.sessions
    return {
      ...data,
      selectedSessionID:
        picked && (!sessions || sessions.some((session) => session.sessionID === picked))
          ? picked
          : null,
    }
  }
  const expectedKey = () => keyedSource()?.key ?? ""
  const visibleData = () => {
    const data = stateData()
    return data.key === expectedKey() ? data : emptyRadarMonitorData(expectedKey())
  }
  const details = () => storedDetails(prefs(), props.view)
  const changeScope = (choice: MonitorScopeChoice) =>
    save(
      choice === "session"
        ? { scope: "session" }
        : { scope: "project", includeUnmanagedSessions: choice === "project-all" },
    )
  const locationStatus = createPanelStatus(() => ({
    subject: "live activity",
    hasContent: false,
    loading: !binding.error(),
    ...(binding.error() ? { error: panelErrorMessage(binding.error()) } : {}),
  }))
  const navigation = binding.navigation
  const taskProject = (taskID: string) =>
    visibleData().live?.sessions.find((row) => row.assignment?.taskID === taskID)?.assignment
      ?.projectDirectory

  return (
    <Show
      when={current()}
      fallback={
        <div class="lazers-radar lazers-radar-monitor" data-inspector="false">
          <RadarHeader
            ui={ctx.ui}
            flowOnly={props.flowOnly}
            view={props.view}
            onView={props.onView}
            scope={prefs().scope === "session" ? "session" : "project"}
            sessionScope={current()?.scope !== undefined}
            onScope={changeScope}
            connection={connectionChip(binding.error() ? "offline" : "reconnecting")}
          />
          <div class="lazers-radar-top">
            <PanelStatus ui={ctx.ui} status={locationStatus} skeleton="rows" />
          </div>
        </div>
      }
    >
      <RadarMonitorView
        ui={ctx.ui}
        flowOnly={props.flowOnly}
        data={visibleData}
        view={props.view}
        scope={current()?.scope}
        operator={current()?.scope === undefined}
        anchorSessionID={current()?.scope?.sessionID}
        includeUnmanagedSessions={prefs().includeUnmanagedSessions}
        monoFont={ctx.appearance.font("mono")}
        details={details()}
        onDetailsChange={(change) => save(detailsChange(prefs(), props.view, change))}
        onScopeChange={changeScope}
        onSelectSession={(sessionID) => {
          setChosen(sessionID)
          save({ monitorSessionID: sessionID })
        }}
        history={historySource()}
        showIdle={prefs().showIdle === true}
        onShowIdleChange={(showIdle) => save({ showIdle })}
        onView={props.onView}
        onOpenLifecycle={props.flowOnly ? undefined : () => props.onView("lifecycle")}
        onOpenTasks={navigation.openTasks}
        onOpenWorker={navigation.openWorker}
        onOpenTask={
          navigation.openTask
            ? (taskID, owner) => navigation.openTask?.(taskID, owner ?? taskProject(taskID))
            : undefined
        }
        onOpenTrajectory={
          navigation.openTrajectory
            ? (taskID, reference) =>
                navigation.openTrajectory?.(taskID, reference, taskProject(taskID))
            : undefined
        }
        onOpenReview={
          navigation.openReview
            ? (target) => navigation.openReview?.(target, taskProject(target.taskID))
            : undefined
        }
      />
    </Show>
  )
}

export function RadarSurface(props: {
  ctx: RadarUi
  binding: RadarSurfaceBinding
  flowOnly?: boolean
}) {
  const view = () => (props.flowOnly ? "flow" : props.binding.preferences.view())
  const changeView = props.binding.preferences.changeView
  return (
    <Show when={props.binding.visible()}>
      <Show
        when={view() === "lifecycle"}
        fallback={
          <RadarLiveMonitorPanel {...props} view={view() as RadarViewChoice} onView={changeView} />
        }
      >
        <RadarDiagnosticsPanel {...props} onBack={() => changeView("flow")} onView={changeView} />
      </Show>
    </Show>
  )
}

function RadarPanel(props: PanelProps & { ctx: RadarContext; navigation: RadarNavigation }) {
  const frame = usePanel()
  const store = () => props.ctx.stores.radarView(props.session)
  const radarLocation = createRadarLocation(props)
  const projectKey = () => {
    const value = radarLocation.current()
    return value ? JSON.stringify([value.server, value.project]) : ""
  }
  const savedView = () => {
    const key = projectKey()
    const value = (key ? store().value?.projects[key] : undefined) ?? initialProject
    return value[value.scope].view
  }
  /** Monitor, Map and Flow: one switch. Monitor and Map share the live panel; Flow keeps its own. */
  const view = (): RadarViewChoice | "lifecycle" =>
    store().value?.diagnostics !== true
      ? "monitor"
      : savedView() === "lifecycle"
        ? "lifecycle"
        : savedView() === "flow"
          ? "flow"
          : "map"
  const changeView = (next: RadarViewChoice | "lifecycle") => {
    const key = projectKey()
    store().update((draft) => {
      draft.diagnostics = next !== "monitor"
      if (next === "monitor" || !key) return
      const value = draft.projects[key] ?? initialProject
      const scope = value.scope
      const changed = { ...value[scope], view: next }
      draft.projects[key] =
        scope === "session" ? { ...value, session: changed } : { ...value, project: changed }
    })
  }
  const prefs = () => {
    const state = store().value?.projects[projectKey()] ?? initialProject
    return { ...initial, ...state[state.scope], scope: state.scope }
  }
  const scopePreference = createMemo(() => prefs().scope)
  const connection = createMemo<RadarConnection | undefined>(() => {
    const value = radarLocation.current()
    if (!value) return undefined
    const scope = scopePreference()
    return {
      key: JSON.stringify([value.server, value.project, value.session, scope]),
      projectDirectory: value.project,
      scope: { kind: scope, sessionID: value.session },
      transport: (signal) =>
        rpcStreamsTransport(() => value.client.rpc(Streams) as unknown as StreamsRpc, signal, {
          location: { directory: value.project },
        }),
    }
  })
  const taskTarget = (taskID: string) => {
    const value = radarLocation.current()
    return value
      ? { taskID, projectID: value.projectID, projectDirectory: value.project }
      : undefined
  }
  const binding: RadarSurfaceBinding = {
    visible: frame.visible,
    ready: () => store().ready(),
    online: () => props.session.server.connected,
    error: () => radarLocation.location.error,
    connection,
    preferences: {
      value: prefs,
      view,
      changeView,
      update: (change) => saveRadarView(props.ctx, props.session, projectKey(), change),
    },
    navigation: {
      openTasks: () =>
        props.ctx.layout.open(`${props.ctx.id}:tasks`, props.session, { tab: "select" }),
      openWorker: (sessionID) =>
        props.ctx.tabs.open({ server: props.session.server.id, id: sessionID }, { focus: true }),
      ...(props.navigation.openTask
        ? {
            openTask: (taskID) => {
              const target = taskTarget(taskID)
              if (target) props.navigation.openTask?.(props.session, target)
            },
          }
        : {}),
      ...(props.navigation.openTrajectory
        ? {
            openTrajectory: (taskID, reference) => {
              const target = taskTarget(taskID)
              if (target)
                props.navigation.openTrajectory?.(props.session, {
                  ...target,
                  reference: reference ?? `Task ${taskID.slice(0, 8)}`,
                })
            },
          }
        : {}),
      ...(props.navigation.openReview
        ? {
            openReview: (request) => {
              const target = taskTarget(request.taskID)
              if (target && props.navigation.openReview)
                openRadarReview({
                  open: props.navigation.openReview,
                  session: props.session,
                  ...target,
                  ...request,
                })
            },
          }
        : {}),
    },
  }
  return <RadarSurface ctx={props.ctx} binding={binding} />
}

export function setupRadarPanel(ctx: RadarContext, navigation: RadarNavigation = {}) {
  const Ui = ctx.ui
  registerRadarPanel(
    ctx,
    bindPlugin((props: PanelProps) => <RadarPanel {...props} ctx={ctx} navigation={navigation} />),
    () => (
      <div class="flex min-w-0 items-center gap-1.5">
        <Ui.Icon name="eye" size="small" class="shrink-0" />
        <span class="truncate">Radar</span>
      </div>
    ),
  )
}

import { Show, For } from "solid-js"
import { isAgentSubject } from "./agent-ids.ts"
import type { JSX } from "solid-js"
import type { ModelsController } from "./models-controller.ts"
import { routeLabel } from "./comparison-presentation.ts"
import { agentModelText, agentSourceText, modelPersonaLabels } from "./panel-shared.ts"
import { PanelStatus, createPanelStatus } from "../panel-status.tsx"
import { Segmented, SplitPane, revealDetails } from "./panel-layout.tsx"

const personaIcons = {
  ui: "window-cursor",
  systems: "server",
  "small-refactoring": "edit-small-2",
} as const

const agentIcons = {
  architect: "brain",
  implementor: "code",
  auditor: "review",
  verifier: "window-cursor",
  planning: "magnifying-glass",
  "gambit-builder": "magnifying-glass",
} as const

/** Writes recorded across the task, project and shared layers of one persona. */
function historyChanges(persona: {
  layers: Record<"task" | "project" | "shared", { revision: number } | null | undefined>
}) {
  return (["task", "project", "shared"] as const).reduce(
    (total, scope) => total + (persona.layers[scope]?.revision ?? 0),
    0,
  )
}

export function AssignmentsView(props: {
  ctl: ModelsController
  header: JSX.Element
  sharedOnly?: boolean
  openAgentSettings?: (agentID: string) => void
  instructionsOpen?: boolean
  agentInstructions?: JSX.Element
}) {
  const ctl = props.ctl
  const {
    Ui,
    assignmentBlocked,
    assignmentBusy,
    assignmentCanSave,
    assignmentDirty,
    assignmentEditorTitleID,
    assignmentInheritedRoute,
    assignmentLayer,
    assignmentLayerLabel,
    assignmentPersona,
    assignmentNative,
    assignmentPendingElsewhere,
    assignmentPinIntent,
    assignmentPrefill,
    assignmentRoute,
    assignmentScope,
    assignmentScopeLabel,
    assignmentSettings,
    assignmentVariantChoices,
    assignmentVariantLabel,
    assignmentWrite,
    catalogEmpty,
    retryCatalog,
    disconnected,
    modelSelectionCaption,
    openAssignmentModelPicker,
    personas,
    removeAssignmentRoute,
    revertAssignmentRoute,
    saveAssignmentRoute,
    selectAssignmentPersona,
    selectAssignmentScope,
    selectedCatalogModel,
    state,
    updateAssignmentRoute,
    useInheritedAssignmentRoute,
    visible,
    agentRoutes,
    agentSubjects,
  } = ctl
  const agentRows = () =>
    props.sharedOnly
      ? agentRoutes().map((agent) => {
          const model =
            agentSubjects().find((subject) => subject.persona === agent.agentID)?.layers.shared
              ?.route ?? null
          return { ...agent, model, source: model ? ("shared" as const) : ("none" as const) }
        })
      : agentRoutes()
  const historyCount = (persona: Parameters<typeof historyChanges>[0]) =>
    props.sharedOnly ? (persona.layers.shared?.revision ?? 0) : historyChanges(persona)

  const assignStatus = createPanelStatus(() => ({
    subject: "assignments",
    hasContent: Boolean(visible()?.settings),
    loading: !visible() || Boolean(visible()?.settingsLoading && !visible()?.settings),
    disconnected: disconnected(),
    error: visible()?.settingsError ?? "",
  }))

  const PersonaRows = () => (
    <section
      class="lazers-models-assignments"
      role="tabpanel"
      id="lazers-models-assignments-panel"
      aria-labelledby="lazers-models-assignments-tab"
    >
      <PanelStatus
        ui={Ui}
        status={assignStatus}
        onRetry={() => void state.refreshSettings()}
        skeleton="rows"
      />
      <Show when={assignStatus.showContent()}>
        <div class="lazers-models-assignment-heading">
          <strong>LAZERS agents</strong>
          <span>
            These are the agents LAZERS starts and routes. OpenCode-managed agents only appear here
            when LAZERS has a live assignment for them.
          </span>
        </div>
        <div
          class="lazers-models-assignment-rows"
          role="group"
          aria-label="Agent routes"
          data-panel-dimmed={assignStatus.dimmed()}
        >
          <For each={agentRows()}>
            {(agent) => (
              <>
                <button
                  type="button"
                  class="lazers-models-assignment-row"
                  data-agent={agent.agentID}
                  aria-pressed={assignmentNative() && assignmentPersona() === agent.agentID}
                  onClick={() => {
                    revealDetails(ctl)
                    selectAssignmentPersona(agent.agentID, true)
                  }}
                >
                  <Ui.Icon
                    name={
                      Object.hasOwn(agentIcons, agent.agentID)
                        ? agentIcons[agent.agentID as keyof typeof agentIcons]
                        : "code"
                    }
                    size="small"
                  />
                  <strong>{agent.label}</strong>
                  <Show
                    when={agentModelText(agent)}
                    fallback={
                      <span class="lazers-models-assignment-route">
                        {props.sharedOnly ? "No global default" : "Uses the session model"}
                      </span>
                    }
                  >
                    {(text) => (
                      <>
                        <code class="lazers-models-assignment-route">{text()}</code>
                        <small>{agentSourceText(agent.source)}</small>
                      </>
                    )}
                  </Show>
                </button>
                <Show when={agent.agentID === "implementor"}>
                  <For each={personas()}>
                    {(persona) => {
                      const route = () =>
                        props.sharedOnly
                          ? persona.layers.shared?.route
                          : persona.resolution.status === "assigned"
                            ? persona.resolution.route
                            : undefined
                      return (
                        <button
                          type="button"
                          class="lazers-models-assignment-row"
                          data-persona-row
                          aria-pressed={
                            !assignmentNative() && assignmentPersona() === persona.persona
                          }
                          onClick={() => {
                            revealDetails(ctl)
                            selectAssignmentPersona(persona.persona, false)
                          }}
                        >
                          <Ui.Icon
                            name={personaIcons[persona.persona as keyof typeof personaIcons]}
                            size="small"
                          />
                          <strong>{persona.personaLabel}</strong>
                          <Show
                            when={route()}
                            fallback={
                              <span class="lazers-models-assignment-route">
                                {props.sharedOnly
                                  ? "No global default"
                                  : "Uses Implementor default"}
                              </span>
                            }
                          >
                            {(model) => (
                              <>
                                <code class="lazers-models-assignment-route">
                                  {model().id}
                                  {model().variant ? ` · ${model().variant}` : ""}
                                </code>
                                <small>
                                  {props.sharedOnly
                                    ? "shared"
                                    : persona.resolution.status === "assigned"
                                      ? persona.resolution.provenance.target.scope
                                      : ""}
                                </small>
                              </>
                            )}
                          </Show>
                        </button>
                      )
                    }}
                  </For>
                </Show>
              </>
            )}
          </For>
        </div>
        <p class="lazers-models-assignment-hint">
          Used when LAZERS starts or continues an Architect session, and for every Implementor and
          Auditor run; the planning agents share one route and follow the Implementor until it is
          set. A model you pick yourself for a session you start still applies to that session.
        </p>
      </Show>
    </section>
  )

  /** The pane's one line: persona, then its model and effort. Also the collapsed pane. */
  const detailsHeader = () => {
    const persona = assignmentSettings()
    if (!persona) return undefined
    return (
      <span class="lazers-models-selected-identity">
        <h2 id={assignmentEditorTitleID()}>{persona.personaLabel}</h2>
        <code>
          {modelSelectionCaption()}
          {assignmentRoute().variant ? ` · ${assignmentRoute().variant}` : ""}
        </code>
        <Show when={assignmentDirty()}>
          <span class="lazers-models-selected-price">Edited · not saved</span>
        </Show>
      </span>
    )
  }
  const detailsActions = () =>
    assignmentSettings() ? (
      <>
        <Ui.Button
          size="small"
          variant="contrast"
          disabled={!assignmentCanSave()}
          busy={assignmentBusy()}
          onClick={saveAssignmentRoute}
        >
          Save
        </Ui.Button>
        <Ui.Button
          size="small"
          variant="ghost-muted"
          disabled={!assignmentDirty() || assignmentBlocked()}
          onClick={revertAssignmentRoute}
        >
          Revert
        </Ui.Button>
      </>
    ) : undefined
  const AssignmentEditor = () => (
    <Show when={assignmentSettings()}>
      {(persona) => (
        <section
          class="lazers-models-assignment-editor"
          aria-labelledby={assignmentEditorTitleID()}
        >
          <Show when={visible()?.catalogStatus === "loading"}>
            <p class="lazers-models-catalog-status" role="status">
              <Ui.Loader size="small" /> Loading native models…
            </p>
          </Show>
          <Show when={visible()?.catalogStatus === "unavailable"}>
            <div class="lazers-models-catalog-status" role="status">
              <span>Model catalog unavailable. Custom routes remain available.</span>
              <Ui.Button size="small" variant="ghost-muted" onClick={retryCatalog}>
                Retry catalog
              </Ui.Button>
              <details class="lazers-models-catalog-error">
                <summary>Catalog details</summary>
                <p>{visible()?.catalogError}</p>
              </details>
            </div>
          </Show>
          <Show when={catalogEmpty()}>
            <p class="lazers-models-catalog-status" role="status">
              No models are listed. Custom routes remain available.
            </p>
          </Show>
          <div class="lazers-models-assignment-fields">
            <Show
              when={
                props.openAgentSettings &&
                !props.sharedOnly &&
                assignmentNative() &&
                assignmentPersona() !== "planning" &&
                assignmentPersona()
              }
            >
              {(agentID) => (
                <div class="lazers-models-form-row">
                  <span>Project instructions</span>
                  <Ui.Button
                    size="small"
                    variant="ghost-muted"
                    aria-expanded={props.instructionsOpen}
                    onClick={() => props.openAgentSettings?.(agentID())}
                  >
                    {props.instructionsOpen ? "Close editor" : "Edit instructions"}
                  </Ui.Button>
                </div>
              )}
            </Show>
            <Show when={props.instructionsOpen}>{props.agentInstructions}</Show>
            <div class="lazers-models-form-row lazers-models-assignment-choice">
              <span>Model</span>
              <Ui.Button
                size="small"
                icon="chevron-down"
                class="lazers-models-form-control"
                disabled={
                  assignmentBlocked() || visible()?.catalogStatus !== "ready" || catalogEmpty()
                }
                onClick={() => void openAssignmentModelPicker()}
              >
                {modelSelectionCaption()}
              </Ui.Button>
            </div>
            <div class="lazers-models-form-row lazers-models-assignment-choice">
              <span>Effort</span>
              <Ui.Menu
                label={assignmentVariantLabel()}
                trigger="button"
                icon="chevron-down"
                disabled={assignmentBlocked() || !selectedCatalogModel()}
                items={[
                  { label: "Default", onSelect: () => updateAssignmentRoute({ variant: "" }) },
                  ...assignmentVariantChoices().map((variant) => ({
                    label: variant,
                    onSelect: () => updateAssignmentRoute({ variant }),
                  })),
                ]}
              />
            </div>
            <div class="lazers-models-form-row">
              <span>Applies to</span>
              <Show when={!props.sharedOnly} fallback={<span>All projects</span>}>
                <Segmented
                  label="Applies to"
                  value={assignmentScope()}
                  onChange={selectAssignmentScope}
                  options={[
                    { value: "shared", label: "All projects" },
                    { value: "project", label: "This project" },
                    // An agent is the same agent in every task: only personas have a task override.
                    ...(visible()?.selectedTaskID &&
                    !isAgentSubject(persona().persona, persona().subjectKind)
                      ? [{ value: "task" as const, label: "This task" }]
                      : []),
                  ]}
                />
              </Show>
            </div>
          </div>
          <Show when={assignmentPrefill()?.persona === persona().persona && assignmentPrefill()}>
            {(prefill) => (
              <Show when={prefill().summary}>
                {(summary) => (
                  <p class="lazers-models-from-compare">
                    <Ui.Icon name="arrow-right" size="small" /> From Compare: {summary()}
                  </p>
                )}
              </Show>
            )}
          </Show>
          <Show when={!assignmentLayer()?.route ? assignmentInheritedRoute() : undefined}>
            {(inherited) => (
              <div class="lazers-models-assignment-inherited">
                <Show when={!assignmentPinIntent()}>
                  <Ui.Button
                    size="small"
                    variant="ghost-muted"
                    disabled={assignmentBlocked()}
                    onClick={useInheritedAssignmentRoute}
                  >
                    Pin inherited route here
                  </Ui.Button>
                </Show>
                <Show when={assignmentPinIntent()}>
                  <p role="status">
                    Saving will pin the {assignmentScopeLabel(inherited().scope)} route at{" "}
                    {assignmentScopeLabel(assignmentScope())}.
                  </p>
                </Show>
              </div>
            )}
          </Show>
          <p class="lazers-models-note">New workers use this route. Running workers keep theirs.</p>
          <Show when={assignmentPendingElsewhere()}>
            {(write) => (
              <p role="status">
                {modelPersonaLabels[write().persona]} has an unresolved save at{" "}
                {assignmentScopeLabel(write().target?.scope ?? "task")}. Select that assignment to
                review it before saving another.
              </p>
            )}
          </Show>
          <Show when={assignmentWrite()}>
            {(write) => {
              const alert = () => ["uncertain", "conflict", "failed"].includes(write().status)
              const statusLabel = () => {
                switch (write().status) {
                  case "saving":
                  case "verifying":
                    return "Saving…"
                  case "confirmed":
                    return "Saved"
                  case "uncertain":
                    return "Write unconfirmed"
                  case "conflict":
                    return "Updated elsewhere"
                  case "failed":
                    return "Could not save"
                }
              }
              const targetLabel = () => {
                const target = write().target
                if (!target) return "No target"
                return target.scope === "task"
                  ? `Task override · ${visible()?.settings?.projectDirectory ?? "current project"} · ${target.taskID}`
                  : target.scope === "project"
                    ? `Project override · ${visible()?.settings?.projectDirectory ?? "current project"}`
                    : assignmentScopeLabel(target.scope)
              }
              const requestRouteLabel = () => {
                const route = write().route
                return route
                  ? `${route.providerID} / ${route.id}${route.variant ? ` · ${route.variant}` : ""}`
                  : "remove override"
              }
              return (
                <div
                  class="lazers-models-assignment-feedback"
                  data-status={write().status}
                  role={alert() ? "alert" : "status"}
                  aria-live={alert() ? "assertive" : "polite"}
                >
                  <p>{statusLabel()}</p>
                  <Show when={write().status === "uncertain"}>
                    <Ui.Button
                      size="small"
                      variant="ghost-muted"
                      busy={assignmentBusy()}
                      onClick={() => void state.recheckAssignmentWrite()}
                    >
                      Check saved settings
                    </Ui.Button>
                  </Show>
                  <Show when={write().status === "conflict" || write().status === "failed"}>
                    <Ui.Button
                      size="small"
                      variant="ghost-muted"
                      busy={visible()?.settingsLoading}
                      onClick={() => void state.refreshSettings()}
                    >
                      Reload current settings
                    </Ui.Button>
                  </Show>
                  <details class="lazers-models-assignment-write-details">
                    <summary>Write details</summary>
                    <p>{write().message}</p>
                    <p>
                      {modelPersonaLabels[write().persona]} · {targetLabel()} · expected revision{" "}
                      {write().expectedRevision}
                      {write().revision == null ? "" : ` · observed revision ${write().revision}`}
                    </p>
                    <p>Requested route: {requestRouteLabel()}</p>
                  </details>
                </div>
              )
            }}
          </Show>
          <details class="lazers-models-disclosure lazers-models-assignment-manual-route">
            <summary>
              <span>Other model ID</span>
            </summary>
            <p>Use exact IDs when a route is missing from the native catalog.</p>
            <div class="lazers-models-assignment-manual-fields">
              <div class="lazers-models-assignment-field">
                <span>Provider ID</span>
                <Ui.TextInput
                  label="Provider ID"
                  value={assignmentRoute().providerID}
                  onInput={(providerID) => updateAssignmentRoute({ providerID })}
                  disabled={assignmentBlocked()}
                />
              </div>
              <div class="lazers-models-assignment-field">
                <span>Model ID</span>
                <Ui.TextInput
                  label="Model ID"
                  value={assignmentRoute().id}
                  onInput={(id) => updateAssignmentRoute({ id })}
                  disabled={assignmentBlocked()}
                />
              </div>
              <div class="lazers-models-assignment-field">
                <span>Variant / effort (optional)</span>
                <Ui.TextInput
                  label="Variant / effort (optional)"
                  value={assignmentRoute().variant}
                  onInput={(variant) => updateAssignmentRoute({ variant })}
                  disabled={assignmentBlocked()}
                />
              </div>
            </div>
          </details>
          <details class="lazers-models-disclosure lazers-models-assignment-layers">
            <summary>
              <span>History</span>
              <Show when={historyCount(persona()) > 0}>
                <span class="lazers-models-disclosure-hint">
                  {historyCount(persona())} {historyCount(persona()) === 1 ? "change" : "changes"}
                </span>
              </Show>
            </summary>
            <p class="lazers-models-assignment-current">
              <strong>{props.sharedOnly ? "Current default" : "Current override"}:</strong>{" "}
              {assignmentLayer()?.route
                ? routeLabel({
                    providerID: assignmentLayer()!.route!.providerID,
                    modelID: assignmentLayer()!.route!.id,
                    variant: assignmentLayer()!.route!.variant ?? null,
                  })
                : assignmentLayer()
                  ? "Removed"
                  : "Not set"}
            </p>
            <Show when={!props.sharedOnly}>
              <Show when={!isAgentSubject(persona().persona, persona().subjectKind)}>
                <p>{assignmentLayerLabel("Task override", persona().layers.task)}</p>
              </Show>
              <p>{assignmentLayerLabel("Project override", persona().layers.project)}</p>
            </Show>
            <p>{assignmentLayerLabel("Shared default", persona().layers.shared)}</p>
            <Ui.Button
              size="small"
              variant="ghost-muted"
              disabled={!assignmentLayer()?.route || assignmentBlocked()}
              onClick={removeAssignmentRoute}
            >
              {props.sharedOnly ? "Remove default" : "Remove override"}
            </Ui.Button>
          </details>
        </section>
      )}
    </Show>
  )

  return (
    <SplitPane
      ctl={ctl}
      empty="No persona selected"
      detailsHeader={detailsHeader()}
      detailsActions={detailsActions()}
      header={props.header}
      top={<PersonaRows />}
      bottom={<AssignmentEditor />}
    />
  )
}

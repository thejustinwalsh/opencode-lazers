import {
  For,
  Show,
  batch,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  untrack,
} from "solid-js"
import type { Accessor } from "solid-js"
import type { ServerRef, SetupContext } from "@opencode/plugin/gui"
import { RadarSurface } from "../radar/panel.tsx"
import type { RadarConnection, RadarSurfaceBinding } from "../radar/surface-binding.ts"
import { TasksSurface, type TaskContext } from "../tasks/panel.tsx"
import { createDashboardTasksBinding } from "../tasks/dashboard-binding.ts"
import { DashboardAutomataPanel } from "../automata/dashboard-panel.tsx"
import { DashboardModelsPanel } from "../models/comparison-panel.tsx"
import type { OperatorScope, OperatorTarget } from "../projects/operator-contract.ts"
import { taskDetailRef } from "../streams/sources/tasks-ref.ts"
import { reviewRequestForAttempt } from "../code-review/ui/attempt-navigation.ts"
import { resolvePanelProject } from "../panel-project.ts"
import { observeDashboard, type DashboardEndpoint } from "./connection.ts"
import { dashboardPreferences, type DashboardStore } from "./preferences.ts"
import { dashboardNavigation, type DashboardOpeners } from "./navigation.ts"
import { DashboardSplitLayout } from "./split-layout.tsx"

type DashboardHost = Pick<
  SetupContext<unknown>,
  | "ui"
  | "appearance"
  | "dialogs"
  | "desktop"
  | "system"
  | "servers"
  | "sessions"
  | "screen"
  | "layout"
  | "tabs"
  | "toast"
>

const tabs = ["tasks", "automata", "models"] as const
const label = { tasks: "Tasks", automata: "Automata", models: "Models" }
const all = { kind: "all" } as const

type ShellProps = {
  ctx: DashboardHost
  store: DashboardStore
  taskStore: TaskContext["stores"]["dashboardTaskView"]
  openers: DashboardOpeners
  dismiss(): void
}

export function DashboardShell(props: ShellProps) {
  const servers = createMemo(() =>
    props.ctx.servers
      .list()
      .map((id) => props.ctx.servers.get(id))
      .filter((server): server is ServerRef => server !== undefined),
  )
  const server = createMemo(
    () =>
      servers().find((ref) => ref.id === props.store.value.server) ??
      servers().find((ref) => ref.builtin) ??
      servers()[0],
  )
  const project = () => props.store.value.scope[server()?.id ?? ""]
  const target = createMemo<OperatorTarget>(() => {
    const key = project()
    return key ? { kind: "project", key } : all
  })
  const observation = observeDashboard(server, target)
  let scopeSelect: HTMLSelectElement | undefined
  createEffect(() => {
    const endpoint = observation.endpoint()
    const key = project() ?? ""
    if (!endpoint || !scopeSelect) return
    if (key && !endpoint.registry.coverage.projects.some((entry) => entry.key === key)) {
      selectProject("")
      return
    }
    // Options arrive with endpoint discovery, after the saved scope is read.
    scopeSelect.value = key
  })
  const preferenceKey = () => {
    const endpoint = observation.endpoint()
    return endpoint
      ? JSON.stringify([endpoint.server, endpoint.registry.coverage.datastore.id, project() ?? ""])
      : ""
  }
  const prefs = dashboardPreferences(props.store, preferenceKey)
  const selectProject = (key: string) => {
    const id = server()?.id
    if (id)
      props.store.update((draft) => {
        draft.scope[id] = key
      })
  }
  const error = () => observation.error()
  return (
    <div class="lazers-dashboard-window lazers-dashboard-dialog">
      <div class="lazers-dashboard-toolbar">
        <label>
          Server{" "}
          <select
            value={server()?.id ?? ""}
            onChange={(event) => {
              const id = event.currentTarget.value
              props.store.update((draft) => {
                draft.server = id
              })
            }}
          >
            <For each={servers()}>
              {(ref) => (
                <option value={ref.id} selected={server()?.id === ref.id}>
                  {ref.name}
                </option>
              )}
            </For>
          </select>
        </label>
        <label>
          Scope{" "}
          <select
            ref={(element) => {
              scopeSelect = element
            }}
            onChange={(event) => selectProject(event.currentTarget.value)}
          >
            <option value="">All projects</option>
            <For each={observation.endpoint()?.registry.coverage.projects}>
              {(entry) => <option value={entry.key}>{entry.name}</option>}
            </For>
          </select>
        </label>
        <button type="button" onClick={observation.refresh}>
          Refresh scope
        </button>
      </div>
      <Show
        when={observation.endpoint()}
        keyed
        fallback={
          <p role="status">
            {error()
              ? String(error())
              : server()?.connected
                ? "Finding a loaded LAZERS endpoint…"
                : "No connected server."}
          </p>
        }
      >
        {(endpoint) => (
          <DashboardContent
            {...props}
            endpoint={endpoint}
            target={target}
            scope={observation.scope}
            error={error}
            prefs={prefs}
            selectProject={selectProject}
          />
        )}
      </Show>
    </div>
  )
}

function DashboardContent(
  props: ShellProps & {
    endpoint: DashboardEndpoint
    target: Accessor<OperatorTarget>
    scope: Accessor<OperatorScope | undefined>
    error: Accessor<unknown>
    prefs: ReturnType<typeof dashboardPreferences>
    selectProject(key: string): void
  },
) {
  const { endpoint, prefs, ctx } = props
  const dashboard = endpoint.dashboard
  const client = endpoint.client
  const server = () => endpoint.server
  const online = () => ctx.servers.get(endpoint.server)?.connected === true
  const nav = dashboardNavigation(
    ctx,
    server,
    client,
    endpoint.signal,
    props.openers,
    props.dismiss,
  )
  const atTask = (taskID: string, revealing: (directory: string, origin?: string) => void) => {
    const scope = props.scope()
    if (!scope) return
    void dashboard.sources
      .read(scope.target, taskDetailRef, {
        filter: { task: taskID },
        order: "task",
        window: 1,
      })
      .then(([row]) => {
        if (props.scope() !== scope || !row || typeof row.project_directory !== "string") return
        revealing(
          row.project_directory,
          typeof row.session_id === "string" ? row.session_id : undefined,
        )
      })
      .catch((error) => {
        if (!endpoint.signal.aborted && props.scope() === scope)
          ctx.toast.show({
            title: "Could not find task owner",
            description: String(error),
            variant: "error",
          })
      })
  }
  const tab = () => prefs.read()?.tab ?? "tasks"
  const loadedOwners = createMemo(() =>
    (props.scope()?.coverage.projects ?? []).flatMap((project) =>
      project.checkouts
        .filter((item) => item.loaded)
        .map(({ directory }) => ({
          operator: { kind: "project" as const, key: project.key, directory },
          label: `${project.name} · ${directory}`,
        })),
    ),
  )
  const owner = () =>
    loadedOwners().find(({ operator }) => operator.directory === prefs.read()?.owner) ??
    (loadedOwners().length === 1 ? loadedOwners()[0] : undefined)
  const modelsCheckout = createMemo(
    () =>
      owner()?.operator ??
      loadedOwners().find(({ operator }) => operator.directory === endpoint.directory)?.operator ??
      loadedOwners()[0]?.operator,
  )
  const [nativeProject, setNativeProject] = createSignal<{ directory: string; id: string }>()
  const [projectError, setProjectError] = createSignal("")
  createEffect(() => {
    const directory = modelsCheckout()?.directory
    if (!directory || tab() !== "models" || nativeProject()?.directory === directory) return
    const operation = new AbortController()
    onCleanup(() => operation.abort())
    const signal = AbortSignal.any([endpoint.signal, operation.signal])
    setProjectError("")
    void resolvePanelProject(client, directory, signal).then(
      ({ projectID }) => {
        if (!signal.aborted) setNativeProject({ directory, id: projectID })
      },
      (error) => {
        if (!signal.aborted) setProjectError(String(error))
      },
    )
  })
  const modelsOwner = () => {
    const operator = modelsCheckout()
    const project = nativeProject()
    if (operator && project?.directory === operator.directory)
      return { operator, projectID: project.id }
  }
  const [taskReveal, setTaskReveal] = createSignal<{ key: string; taskID: string }>()
  const selectTask = (taskID: string) => {
    prefs.save({ tab: "tasks" })
    tasks.preferences.update({ selectedID: taskID, revealTaskID: taskID, search: "" })
  }
  const tasks = createDashboardTasksBinding({
    client: () => client,
    server,
    observationDirectory: () => endpoint.directory,
    scope: props.scope,
    visible: () => tab() === "tasks",
    online,
    error: props.error,
    dashboard,
    store: props.taskStore,
    navigation: {
      session: nav.open,
      source: nav.source,
      trajectory: (target) =>
        atTask(target.taskID, (projectDirectory, origin) =>
          nav.trajectory({ ...target, projectDirectory }, origin),
        ),
      review: (target) =>
        atTask(target.taskID, (projectDirectory, origin) =>
          nav.review({ ...target, projectDirectory }, origin),
        ),
      radar: (target) =>
        prefs.save({
          radar: {
            ...prefs.radar(),
            view: "monitor",
            taskID: target.taskID,
            monitorSessionID: target.workerSessionID ?? null,
          },
        }),
    },
  })
  createEffect(() => {
    const reveal = taskReveal()
    if (!reveal) return
    const target = props.target()
    if (target.kind !== "project" || target.key !== reveal.key) {
      setTaskReveal(undefined)
      return
    }
    const scope = props.scope()?.target
    if (scope?.kind !== "project" || scope.key !== reveal.key) return
    setTaskReveal(undefined)
    untrack(() => selectTask(reveal.taskID))
  })
  const revealLinkedTask = (taskID: string, directory: string) => {
    if (props.scope()?.directories.includes(directory)) return selectTask(taskID)
    let destination: ReturnType<typeof dashboard.navigation.targetForLink>
    try {
      destination = dashboard.navigation.targetForLink(endpoint.registry, {
        owner_directory: directory,
      })
    } catch {
      ctx.toast.show({ title: "The linked task is outside this Dashboard", variant: "error" })
      return
    }
    batch(() => {
      props.selectProject(destination.key)
      setTaskReveal({ key: destination.key, taskID })
    })
  }
  const radarConnection = createMemo((): RadarConnection | undefined => {
    const scope = props.scope()
    if (!scope) return
    return {
      key: JSON.stringify([
        endpoint.server,
        endpoint.directory,
        scope.coverage.datastore.id,
        scope.target,
        scope.directories,
      ]),
      projectDirectory: scope.directories.includes(endpoint.directory)
        ? endpoint.directory
        : (scope.directories[0] ?? endpoint.directory),
      allProjects: scope.target.kind === "all",
      transport: (signal) => dashboard.sources.transport(scope.target, signal),
    }
  })
  const radar: RadarSurfaceBinding = {
    visible: () => true,
    ready: () => Boolean(props.scope()),
    online,
    error: props.error,
    connection: radarConnection,
    preferences: {
      value: prefs.radar,
      update: (change) => prefs.save({ radar: { ...prefs.radar(), ...change } }),
      view: () => prefs.radar().view,
      changeView: (view) => prefs.save({ radar: { ...prefs.radar(), view } }),
    },
    navigation: {
      openTasks: () => prefs.save({ tab: "tasks" }),
      openWorker: nav.open,
      openTask: selectTask,
      openTrajectory: (taskID, reference) =>
        atTask(taskID, (projectDirectory, origin) =>
          nav.trajectory(
            { taskID, reference: reference ?? taskID, projectDirectory, projectID: "" },
            origin,
          ),
        ),
      openReview: (target) =>
        atTask(target.taskID, (projectDirectory, origin) =>
          nav.review(
            { ...target, projectDirectory, request: reviewRequestForAttempt(target) },
            origin,
          ),
        ),
    },
  }
  return (
    <DashboardSplitLayout
      split={prefs.read()?.split ?? 55}
      onSplit={(split) => prefs.save({ split })}
      primary={<RadarSurface ctx={ctx} binding={radar} />}
      companion={
        <section class="lazers-dashboard-companion" aria-label="Dashboard panels">
          <nav class="lazers-dashboard-toolbar" aria-label="Dashboard tabs">
            <For each={tabs}>
              {(id) => (
                <button
                  type="button"
                  aria-pressed={tab() === id}
                  onClick={() => prefs.save({ tab: id })}
                >
                  {label[id]}
                </button>
              )}
            </For>
          </nav>
          <Show when={tab() !== "tasks" && loadedOwners().length > 1}>
            <label class="lazers-dashboard-toolbar">
              Checkout{" "}
              <select
                value={owner()?.operator.directory ?? ""}
                onChange={(event) => prefs.save({ owner: event.currentTarget.value })}
              >
                <option value="" selected={!owner()}>
                  Select a loaded checkout
                </option>
                <For each={loadedOwners()}>
                  {(choice) => (
                    <option
                      value={choice.operator.directory}
                      selected={owner()?.operator.directory === choice.operator.directory}
                    >
                      {choice.label}
                    </option>
                  )}
                </For>
              </select>
            </label>
          </Show>
          <div class="lazers-dashboard-feature" hidden={tab() !== "tasks"}>
            <TasksSurface ctx={ctx} binding={tasks} clientIdentity={() => client} />
          </div>
          <div class="lazers-dashboard-feature" hidden={tab() !== "automata"}>
            <DashboardAutomataPanel
              ctx={ctx}
              dashboard={dashboard}
              client={() => client}
              server={server}
              target={props.target}
              scope={props.scope}
              active={() => tab() === "automata" && Boolean(props.scope())}
              connected={online}
              preferences={prefs.automata}
              savePreferences={(change) =>
                prefs.save({ automata: { ...prefs.automata(), ...change } })
              }
              createTarget={() => owner()?.operator}
              openSession={(id, _directory, signal) => void nav.openAutomataSession(id, signal)}
              openLink={(target, signal) => {
                if (target.kind === "planning")
                  nav.plan(target.ownerDirectory, target.targetID, target.ownerSession, signal)
                else if (target.taskID) revealLinkedTask(target.taskID, target.ownerDirectory)
              }}
            />
          </div>
          <div class="lazers-dashboard-feature" hidden={tab() !== "models"}>
            <DashboardModelsPanel
              ctx={ctx}
              dashboard={dashboard}
              client={() => client}
              target={props.target}
              active={() => tab() === "models" && Boolean(props.scope())}
              connected={online}
              settingsOwner={modelsOwner}
              canConfigure={() => Boolean(owner())}
              prefs={prefs.models}
              save={(change) => prefs.save({ models: { ...prefs.models(), ...change } })}
              openTrajectory={(target) =>
                atTask(target.taskID, (projectDirectory, origin) =>
                  nav.trajectory({ ...target, projectDirectory }, origin),
                )
              }
            />
            <Show when={projectError()}>{(message) => <p role="status">{message()}</p>}</Show>
          </div>
        </section>
      }
    />
  )
}

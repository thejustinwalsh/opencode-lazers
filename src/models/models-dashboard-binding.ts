import type { OpenCodeClient } from "@opencode/client/promise"
import type { DashboardContext } from "../dashboard/context.ts"
import type { OperatorTarget } from "../projects/operator-contract.ts"
import { Streams } from "../streams/contract.ts"
import { rpcStreamsTransport, type StreamsRpc } from "../streams/gui.ts"
import type { TaskTrajectoryRequest } from "../tasks/panel.tsx"
import type { ModelsBinding, ModelsSource } from "./models-binding.ts"
import { modelsSourceKey } from "./models-binding.ts"
import { createModelsConnection } from "./models-session-connection.ts"
import type { ModelsPreference } from "./panel-shared.ts"
import { createMemo, onCleanup } from "solid-js"
import { unwrap } from "solid-js/store"

export type DashboardModelsOwner = {
  operator: Extract<OperatorTarget, { kind: "project" }> & { directory: string }
  projectID: string
}

export type DashboardModelsOptions = {
  dashboard: DashboardContext
  client(): OpenCodeClient
  active(): boolean
  connected(): boolean
  target(): OperatorTarget
  /** An exact, explicitly selected owner of settings; All Projects itself is not a write target. */
  settingsOwner(): DashboardModelsOwner | undefined
  prefs(): ModelsPreference
  save(change: Partial<ModelsPreference>): void
  openTrajectory(target: TaskTrajectoryRequest): void
}

function projectTransport(client: OpenCodeClient, signal: AbortSignal, target: OperatorTarget) {
  const rpc = client.rpc(Streams)
  return rpcStreamsTransport(
    () => ({
      open: (request, options) => rpc.openOperator({ ...request, target }, options),
      slide: rpc.slide,
      seek: rpc.seek,
      read: rpc.read,
      touch: rpc.touch,
      close: rpc.close,
      events: rpc.events as unknown as StreamsRpc["events"],
    }),
    signal,
  )
}

export function createDashboardModelsBinding(options: DashboardModelsOptions): ModelsBinding {
  const disposal = new AbortController()
  onCleanup(() => disposal.abort())
  const current = createMemo(
    () => {
      const owner = options.settingsOwner()
      if (!owner) return undefined
      return {
        client: unwrap(options.client()),
        server: owner.operator.key,
        projectID: owner.projectID,
        project: owner.operator.directory,
        directory: owner.operator.directory,
        comparisonTarget: options.target(),
        operator: owner.operator,
      }
    },
    undefined,
    {
      equals: (left, right) =>
        left?.client === right?.client && modelsSourceKey(left) === modelsSourceKey(right),
    },
  )
  return {
    current,
    ready: options.active,
    connected: options.connected,
    prefs: options.prefs,
    save: options.save,
    open(source: ModelsSource, signal) {
      const owner = current()
      if (!owner || source !== owner) throw new Error("Models settings owner changed.")
      const connection = createModelsConnection({
        source,
        prefs: options.prefs,
        signal,
        connected: options.connected,
        caller: { operator: owner.operator },
        streamsFor: (signal) => projectTransport(source.client, signal, owner.operator),
        comparisonStreams: projectTransport(source.client, signal, owner.comparisonTarget),
      })
      // Operator actions validate the current loaded owner before routing to the native location.
      const assertCurrent = () => {
        signal.throwIfAborted()
        if (!options.active() || current() !== owner)
          throw new Error("Models settings owner changed.")
      }
      const authorized = async <T>(action: () => Promise<T>) => {
        assertCurrent()
        return options.dashboard.navigation.withOwner(owner.operator, () => {
          assertCurrent()
          return action()
        })
      }
      const { transport } = connection
      return {
        ...connection,
        transport: {
          ...transport,
          refreshSources: (parent, force) =>
            authorized(() => transport.refreshSources(parent, force)),
          configure: (update, signal) => authorized(() => transport.configure(update, signal)),
        },
        configurePriceSources: (revision, sources, deadline) =>
          authorized(() =>
            connection.configurePriceSources(
              revision,
              sources,
              AbortSignal.any([signal, deadline]),
            ),
          ),
      }
    },
    openTrajectory(target) {
      const source = current()
      if (!source || !options.active()) return
      if (target.projectDirectory === source.project) {
        options.openTrajectory(target)
        return
      }
      // The operator directory and native project ID have different namespaces.
      void source.client.project
        .list(undefined, { signal: disposal.signal })
        .then((projects) => {
          if (current() !== source || disposal.signal.aborted || !options.active()) return
          const owner = projects.find((project) => project.canonical === target.projectDirectory)
          if (owner) options.openTrajectory({ ...target, projectID: owner.id })
        })
        .catch(() => undefined)
    },
  }
}

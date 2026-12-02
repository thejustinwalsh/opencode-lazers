import type { OpenCodeClient } from "@opencode/client/promise"
import type { DashboardContext } from "../dashboard/context.ts"
import type { OperatorTarget } from "../projects/operator-contract.ts"
import type { TaskTrajectoryRequest } from "../tasks/panel.tsx"
import type { ModelsBinding, ModelsSource } from "./models-binding.ts"
import { modelsSourceKey } from "./models-binding.ts"
import { createModelsConnection } from "./models-session-connection.ts"
import type { ModelsPreference } from "./panel-shared.ts"
import { createMemo } from "solid-js"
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
  /** An observation endpoint can supply read defaults without being a selected write owner. */
  canConfigure?(): boolean
  prefs(): ModelsPreference
  save(change: Partial<ModelsPreference>): void
  /** The Dashboard host resolves the stored task's owner and the native destination session. */
  openTrajectory(target: TaskTrajectoryRequest): void
}

export function createDashboardModelsBinding(options: DashboardModelsOptions): ModelsBinding {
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
        streamsFor: (signal) => options.dashboard.sources.transport(owner.operator, signal),
        comparisonStreams: options.dashboard.sources.transport(owner.comparisonTarget, signal),
      })
      // Operator actions validate the current loaded owner before routing to the native location.
      const assertCurrent = () => {
        signal.throwIfAborted()
        if (!options.active() || current() !== owner)
          throw new Error("Models settings owner changed.")
      }
      const authorized = async <T>(action: () => Promise<T>) => {
        assertCurrent()
        if (options.canConfigure?.() === false) throw new Error("Choose a loaded project in Scope.")
        return options.dashboard.navigation.withOwner(
          owner.operator,
          () => {
            assertCurrent()
            if (options.canConfigure?.() === false)
              throw new Error("Choose a loaded project in Scope.")
            return action()
          },
          signal,
        )
      }
      const { transport } = connection
      return {
        ...connection,
        transport: {
          ...transport,
          canRefreshSources: options.canConfigure,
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
      if (current() && options.active()) options.openTrajectory(target)
    },
  }
}

import { createLatest, usePanel } from "@opencode/plugin/gui"
import type { PanelProps } from "@opencode/plugin/gui"
import { createMemo } from "solid-js"
import { resolvePanelProject } from "../panel-project.ts"
import { modelsInitialPreference as initial } from "./panel-shared.ts"
import type { ModelsContext, ModelsPreference } from "./panel-shared.ts"
import type { ModelsBinding } from "./models-binding.ts"
import type { TaskTrajectoryOpener } from "../tasks/panel.tsx"
import { createModelsSessionConnection } from "./models-session-connection.ts"

/** Native session ownership and preferences remain separate from the shared Models views. */
export function createModelsSessionBinding(
  props: PanelProps & { ctx: ModelsContext; openTrajectory: TaskTrajectoryOpener },
): ModelsBinding {
  const frame = usePanel()
  const locationRequest = createMemo(
    () => {
      if (!frame.visible() || !props.session.location || !props.session.directory) return undefined
      return {
        lookup: Symbol("models-location"),
        client: props.session.server.client,
        server: props.session.server.id,
        session: props.session.id,
        directory: props.session.directory,
      }
    },
    undefined,
    {
      equals: (previous, next) =>
        previous?.client === next?.client &&
        previous?.server === next?.server &&
        previous?.session === next?.session &&
        previous?.directory === next?.directory,
    },
  )
  const source = createLatest(locationRequest, async (value, signal) => ({
    ...value,
    ...(await resolvePanelProject(value.client, value.directory, signal, value.session)),
  }))
  const current = () => {
    const request = locationRequest()
    if (!request) return undefined
    const value = source.latest
    return value &&
      value.lookup === request.lookup &&
      value.server === props.session.server.id &&
      value.session === props.session.id &&
      value.directory === props.session.directory
      ? value
      : undefined
  }
  const prefs = () => {
    const value = current()
    return value
      ? (props.ctx.stores.modelsView(props.session).value?.projects[value.project] ?? initial)
      : initial
  }
  const save = (change: Partial<ModelsPreference>) => {
    const value = current()
    if (!value) return
    props.ctx.stores.modelsView(props.session).update((draft) => {
      draft.projects[value.project] = { ...(draft.projects[value.project] ?? initial), ...change }
    })
  }
  return {
    current,
    prefs,
    save,
    ready: () => props.ctx.stores.modelsView(props.session).ready(),
    connected: () => props.session.server.connected,
    open: (source, signal) =>
      createModelsSessionConnection(source, prefs, signal, () => props.session.server.connected),
    openTrajectory: (target) => props.openTrajectory(props.session, target),
  }
}

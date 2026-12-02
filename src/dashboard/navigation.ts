import type { SessionRef, SetupContext } from "@opencode/plugin/gui"
import type { OpenCodeClient } from "@opencode/client/promise"
import { createEffect, createRoot, untrack } from "solid-js"
import { sourcePlanLine } from "../tasks/presentation.ts"
import type { TaskReviewOpener, TaskTrajectoryRequest } from "../tasks/panel.tsx"
import type { TasksBinding } from "../tasks/surface-binding.ts"
import { resolvePanelProject } from "../panel-project.ts"

export type DashboardOpeners = {
  trajectory(session: SessionRef, target: TaskTrajectoryRequest): void
  review: TaskReviewOpener
  plan(session: SessionRef, id: string): void
}
type NavigationHost = Pick<
  SetupContext<unknown>,
  "sessions" | "screen" | "tabs" | "layout" | "toast"
>

export function dashboardNavigation(
  ctx: NavigationHost,
  server: () => string | undefined,
  client: OpenCodeClient,
  signal: AbortSignal,
  openers: DashboardOpeners,
  dismiss: () => void,
) {
  const showMissing = () => {
    ctx.toast.show({ title: "Open a session in the destination checkout first", variant: "error" })
  }
  const open = (id: string) => {
    const owner = server()
    if (!owner || signal.aborted) return false
    ctx.tabs.open({ server: owner, id }, { focus: true })
    return true
  }
  const find = (directory: string, id?: string) =>
    ctx.sessions
      .list()
      .find(
        (session) =>
          session.server.id === server() &&
          session.location?.directory === directory &&
          (!id || session.id === id),
      )
  const verify = async (id: string, directory: string, operation: AbortSignal) => {
    if (operation.aborted) return false
    try {
      const entry = await client.session.get({ sessionID: id }, { signal: operation })
      if (operation.aborted) return false
      if (entry.location.directory === directory) return true
    } catch {
      if (operation.aborted) return false
    }
    showMissing()
    return false
  }
  const withLifetime = (operation?: AbortSignal) =>
    operation ? AbortSignal.any([signal, operation]) : signal
  const inCheckout = async (
    directory: string,
    action: (session: SessionRef) => void,
    id?: string,
    operation?: AbortSignal,
  ) => {
    const stop = withLifetime(operation)
    if (stop.aborted) return
    const session = find(directory, id) ?? find(directory)
    if (!session) {
      if (!id) return showMissing()
      if (!(await verify(id, directory, stop)) || stop.aborted) return
      const owner = server()
      open(id)
      createRoot((dispose) => {
        stop.addEventListener("abort", dispose, { once: true })
        createEffect(() => {
          if (owner !== server()) {
            stop.removeEventListener("abort", dispose)
            queueMicrotask(dispose)
            return
          }
          const exact = find(directory, id)
          if (!exact) return
          stop.removeEventListener("abort", dispose)
          untrack(() => action(exact))
          queueMicrotask(dispose)
        })
      })
      return
    }
    open(session.id)
    action(session)
  }
  const source: TasksBinding["navigation"]["source"] = async (target, task, operation) => {
    const owner = task.provenance
    const directory = owner.workspaceDirectory
    const existing = find(directory, owner.sessionID) ?? find(directory)
    const sessionID = existing?.id ?? owner.sessionID
    const stop = withLifetime(operation)
    if ((!existing && !(await verify(sessionID, directory, stop))) || stop.aborted) return
    const serverID = server()
    open(sessionID)
    await new Promise<void>((resolve, reject) => {
      if (stop.aborted) return resolve()
      createRoot((dispose) => {
        const finish = () => {
          dispose()
          resolve()
        }
        stop.addEventListener("abort", finish, { once: true })
        createEffect(() => {
          const session = ctx.sessions.current()
          if (
            session?.id !== sessionID ||
            session.server.id !== serverID ||
            session.location?.directory !== directory
          )
            return
          const files = ctx.screen.current()?.file
          if (!files) return
          dispose()
          void files
            .sync(target.path)
            .then(() => {
              if (stop.aborted || ctx.sessions.current()?.key !== session.key) return
              const content = files.get(target.path)?.content
              const line = sourcePlanLine(target, content?.type === "text" ? content.content : "")
              if (line) files.selection.set(target.path, { start: line, end: line })
              ctx.layout.open(`file:${target.path}`, session)
              dismiss()
            })
            .then(resolve, reject)
            .finally(() => stop.removeEventListener("abort", finish))
        })
      })
    })
  }
  return {
    open: (id: string) => {
      if (open(id)) dismiss()
    },
    openAutomataSession: async (id: string, operation: AbortSignal) => {
      const stop = withLifetime(operation)
      const owner = server()
      if (!owner || stop.aborted) return
      // The run's historical directory does not identify its native session.
      try {
        await client.session.get({ sessionID: id }, { signal: stop })
      } catch {
        if (!stop.aborted && server() === owner)
          ctx.toast.show({
            title: "Could not open the Automata session",
            description: "The selected server could not read this session.",
            variant: "error",
          })
        return
      }
      if (stop.aborted || server() !== owner) return
      ctx.tabs.open({ server: owner, id }, { focus: true })
      dismiss()
    },
    source,
    trajectory: (target: TaskTrajectoryRequest, origin?: string) =>
      inCheckout(
        target.projectDirectory,
        (session) => {
          void resolvePanelProject(
            session.server.client,
            target.projectDirectory,
            signal,
            session.id,
          )
            .then(({ project, projectID }) => {
              if (!signal.aborted && session.server.id === server()) {
                openers.trajectory(session, { ...target, projectDirectory: project, projectID })
                dismiss()
              }
            })
            .catch(() => {
              if (!signal.aborted) showMissing()
            })
        },
        origin,
      ),
    review: (target: Parameters<TaskReviewOpener>[1], origin?: string) =>
      inCheckout(
        target.projectDirectory,
        (session) => {
          openers.review(session, target)
          dismiss()
        },
        origin,
      ),
    plan: (directory: string, id: string, origin: string | null, operation: AbortSignal) =>
      inCheckout(
        directory,
        (session) => {
          openers.plan(session, id)
          dismiss()
        },
        origin ?? undefined,
        operation,
      ),
  }
}

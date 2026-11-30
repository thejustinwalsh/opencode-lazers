import { createEffect, createRoot, untrack } from "solid-js"

type Session = { id: string; server: { id: string }; location?: unknown }

/** What a link of a run opens, and the project and session it belongs to. */
export type LinkTarget = {
  kind: string
  targetID: string
  /** The task Tasks shows for it: the task itself, or a plan's first. */
  taskID: string | null
  ownerDirectory: string
  ownerSession: string | null
}

export type LinkOpeners<S extends Session> = {
  openTask(session: S, target: { projectDirectory: string; taskID: string }): void
  openPlanning(session: S, planningID: string): void
}

/** Whether a link has somewhere to open: a task, a plan with a task, or a draft plan. */
export const opensLink = (target: LinkTarget) =>
  target.kind === "planning" || target.taskID !== null

/**
 * Open a link in a session of the project that owns it. A panel reads its session's project, so a
 * target of another repository opens the session that produced it there, then its panel.
 */
export function openLink<S extends Session>(
  ctx: {
    sessions: { list(): readonly S[] }
    tabs: { open(session: { server: string; id: string }, options: { focus: boolean }): void }
    signal: AbortSignal
  },
  from: { session: S; project: string },
  target: LinkTarget,
  openers: LinkOpeners<S>,
) {
  const open = (session: S) => {
    if (target.kind === "planning") openers.openPlanning(session, target.targetID)
    else if (target.taskID !== null)
      openers.openTask(session, {
        projectDirectory: target.ownerDirectory,
        taskID: target.taskID,
      })
  }
  if (target.ownerDirectory === from.project || target.ownerSession === null)
    return open(from.session)
  const server = from.session.server.id
  const id = target.ownerSession
  ctx.tabs.open({ server, id }, { focus: true })
  // The tab strip lists the session once the host has read it.
  createRoot((dispose) => {
    ctx.signal.addEventListener("abort", dispose, { once: true })
    createEffect(() => {
      const session = ctx.sessions
        .list()
        .find(
          (candidate) =>
            candidate.id === id &&
            candidate.server.id === server &&
            candidate.location !== undefined,
        )
      if (!session) return
      untrack(() => open(session))
      ctx.signal.removeEventListener("abort", dispose)
      queueMicrotask(dispose)
    })
  }, null)
}

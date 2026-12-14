import type { Plugin, ServerRef } from "@opencode/plugin/gui"
import type { FormInfo, SessionInfo } from "@opencode/client/promise"
import { createEffect, onCleanup, untrack } from "solid-js"
import { SessionBindings } from "./session-bindings.ts"
import { SessionTabs } from "./session-tabs-ipc.ts"

type Context = Parameters<Plugin.Setup>[0]
type SessionRole = Pick<SessionInfo, "agent" | "metadata">

function managed(session: SessionRole) {
  const data = session.metadata
  return (
    session.agent === "architect" ||
    data?.lazersContinuation === true ||
    typeof data?.lazersAttemptID === "string" ||
    typeof data?.lazersIntegrationReviewID === "string" ||
    typeof data?.lazersPlanningRun === "string" ||
    typeof data?.lazersGambitRun === "string"
  )
}

export function setupSessionTabs(ctx: Context) {
  if (ctx.app.platform !== "desktop") return
  const ipc = ctx.main(SessionTabs)
  createEffect(() => {
    const keys = ctx.tabs.list().flatMap((tab) => (tab.session ? [tab.session.key] : []))
    void ipc.observe(keys, { signal: ctx.signal }).catch((error) => {
      if (!ctx.signal.aborted)
        console.debug("Could not register open LAZERS session tabs", {
          error: String(error),
        })
    })
  })
  createEffect(() => {
    const connected = ctx.servers
      .list()
      .map((id) => ctx.servers.get(id))
      .filter((server): server is ServerRef => Boolean(server?.connected && server.compatible))
    untrack(() => {
      for (const server of connected) watch(server)
    })
  })

  function watch(server: ServerRef) {
    const controller = new AbortController()
    const signal = controller.signal
    const client = server.client
    const data = server.data
    const opening = new Map<string, Promise<SessionInfo>>()
    const lookup = (id: string) => {
      const prior = opening.get(id)
      if (prior) return prior
      const job = client.session
        .get({ sessionID: id }, { signal })
        .finally(() => opening.delete(id))
      opening.set(id, job)
      return job
    }
    async function show(id: string) {
      if (
        signal.aborted ||
        ctx.tabs.list().some(({ session }) => session?.id === id && session.server.id === server.id)
      )
        return
      const key = server.id + "\n" + id
      if (!(await ipc.claim(key, { signal }))) return
      if (!signal.aborted) ctx.tabs.open({ server: server.id, id }, { focus: false })
    }
    async function consider(id: string, bound = false) {
      const session = data.session.get(id) ?? (await lookup(id))
      if (!session.time.archived && (bound || managed(session))) await show(id)
    }
    const questions = new Set<string>()
    async function considerForm(form: FormInfo) {
      const { id, sessionID } = form
      await consider(sessionID)
      if (signal.aborted || form.metadata?.kind !== "question" || questions.has(id)) return
      const session = data.session.get(sessionID) ?? (await lookup(sessionID))
      if (session.time.archived || !managed(session) || questions.has(id) || signal.aborted) return
      questions.add(id)
      const title = "LAZERS is waiting for you"
      const description = `${session.title} has a question to answer.`
      ctx.toast.show({ title, description, persistent: true })
      await ctx.attention.notify({
        id: `lazers-question:${id}`,
        title,
        message: description,
        variant: "default",
        session: { server: server.id, id: sessionID },
      })
    }
    function report(error: unknown) {
      if (!signal.aborted)
        console.debug("Could not reconcile LAZERS session tabs", {
          server: server.id,
          error: String(error),
        })
    }
    const listeners = [
      data.on("session.created", ({ data: session }) => {
        if (managed(session)) void show(session.sessionID).catch(report)
      }),
      data.on("session.inbox.enqueued", ({ data: event }) => {
        void consider(event.sessionID).catch(report)
      }),
      data.on("session.execution.started", ({ data: event }) => {
        void consider(event.sessionID).catch(report)
      }),
      data.on("form.created", ({ data: event }) => {
        void considerForm(event.form).catch(report)
      }),
      data.on("form.replied", ({ data: event }) => questions.delete(event.id)),
      data.on("form.cancelled", ({ data: event }) => questions.delete(event.id)),
    ]
    type Location = Awaited<ReturnType<typeof client.debug.location.list>>[number]
    async function reconcileBindings(location: Location) {
      const rpc = client.rpc(SessionBindings)
      let cursor: string | undefined
      do {
        const page = await rpc.list({ cursor, limit: 100 }, { location, signal })
        for (const item of page.items) {
          if (signal.aborted) return
          await consider(item.sessionID, true).catch(report)
        }
        cursor = page.nextCursor ?? undefined
      } while (cursor && !signal.aborted)
    }
    async function reconcileForms(location: Location) {
      const forms = await client.form.list({ location }, { signal })
      for (const form of forms.data) await considerForm(form).catch(report)
    }
    async function reconcileActive() {
      const active = await client.session.active({ signal })
      for (const id of Object.keys(active)) await consider(id).catch(report)
    }
    async function reconcileLocations() {
      const locations = await client.debug.location.list({ signal })
      for (const location of locations) {
        if (signal.aborted) return
        await Promise.all([
          reconcileForms(location).catch(report),
          reconcileBindings(location).catch(report),
        ])
      }
    }
    const refresh = () => {
      void reconcileActive().catch(report)
      void reconcileLocations().catch(report)
    }
    listeners.push(ipc.on("windowClosed", refresh))
    refresh()
    onCleanup(() => {
      controller.abort()
      for (const stop of listeners) stop()
    })
  }
}

import type { Plugin } from "@opencode/plugin/gui"
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js"
import { Projects, ProjectSetupSummarySchema } from "../projects/contract.ts"
import { resolvePanelProject } from "../panel-project.ts"
import { Streams } from "../streams/contract.ts"
import { createStream, rpcStreamsTransport, type StreamsRpc } from "../streams/gui.ts"
import { projectsRefs } from "../streams/sources/projects-ref.ts"

type Ctx = Parameters<Plugin.Setup>[0]
type Session = ReturnType<Ctx["sessions"]["list"]>[number]
export function SelectedProject(props: { ctx: Ctx; session: Session }) {
  const [identity, setIdentity] = createSignal<{ key: string; code: string; project: string }>()
  const [error, setError] = createSignal("")
  createEffect(() => {
    const s = props.session
    setIdentity(undefined)
    setError("")
    if (!s.location) return
    let active = true
    const options = { location: { directory: s.location.directory }, signal: props.ctx.signal }
    void Promise.all([
      s.server.client.rpc(Projects).setupStatus({ sessionID: s.id }, options),
      resolvePanelProject(s.server.client, s.location.directory, props.ctx.signal, s.id),
    ])
      .then(([status, project]) => {
        if (!active) return
        if (!status.ok) return setError(status.message)
        setIdentity({ key: status.key, code: status.code, project: project.project })
      })
      .catch((cause) => {
        if (active) setError(String(cause))
      })
    onCleanup(() => {
      active = false
    })
  })
  return (
    <Show
      when={identity()}
      fallback={
        <Show when={error()} fallback={<p>Resolving canonical project…</p>}>
          <p role="alert">Project unavailable: {error()}</p>
        </Show>
      }
    >
      {(value) => <ProjectSummary ctx={props.ctx} session={props.session} identity={value()} />}
    </Show>
  )
}

function ProjectSummary(props: {
  ctx: Ctx
  session: Session
  identity: { key: string; code: string; project: string }
}) {
  const transport = rpcStreamsTransport(
    () => props.session.server.client.rpc(Streams) as unknown as StreamsRpc,
    props.ctx.signal,
    { location: { directory: props.session.location!.directory } },
  )
  const setup = createStream(transport, projectsRefs.setup, () => ({
    filter: { key: props.identity.key },
    order: "key",
    window: 1,
  }))
  const row = createMemo(() => {
    const parsed = ProjectSetupSummarySchema.safeParse(setup.items()[0])
    return parsed.success ? parsed.data : undefined
  })
  return (
    <div>
      <p style={{ "overflow-wrap": "anywhere" }}>
        {props.identity.code} · {props.identity.project} · {props.session.server.id}
      </p>
      <Show when={setup.error()}>
        <p role="alert">Setup status unavailable.</p>
      </Show>
      <Show when={!setup.error() && !setup.loaded()}>
        <p>Loading setup status…</p>
      </Show>
      <Show when={!setup.error() && setup.loaded() && !row()}>
        <p role="alert">Project setup summary is missing or invalid.</p>
      </Show>
      <Show when={!setup.error() && setup.loaded() && row()}>
        {(summary) => (
          <p>
            {summary().state === "active"
              ? `Active profile · revision ${summary().revision}`
              : summary().state === "no-profile"
                ? "No profile · setup is optional"
                : `Profile unreadable · revision ${summary().revision}`}
            <Show when={summary().proofCounts.failed > 0}>
              {" "}
              · {summary().proofCounts.failed} setup proof(s) failed
              {summary().proofDate
                ? ` on ${new Date(summary().proofDate!).toLocaleDateString()}`
                : ""}
              ; historical evidence, not current health.
            </Show>
          </p>
        )}
      </Show>
    </div>
  )
}

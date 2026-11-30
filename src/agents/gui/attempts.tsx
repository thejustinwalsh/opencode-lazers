import type { Plugin } from "@opencode/plugin/gui"
import { createEffect, createSignal, For, onCleanup, Show } from "solid-js"
import { resolvePanelProject } from "../../panel-project.ts"
import { Streams } from "../../streams/contract.ts"
import { createStream, rpcStreamsTransport, type StreamsRpc } from "../../streams/gui.ts"
import {
  agentAttemptsRef,
  agentAttemptStatusRef,
} from "../../streams/sources/trajectory-agent-attempts-ref.ts"

type Ctx = Parameters<Plugin.Setup>[0]
type Session = ReturnType<Ctx["sessions"]["list"]>[number]
type Target = { projectDirectory: string; projectID: string; taskID: string; attemptID: string }
type Identity = { project: string; projectID: string }

export function AgentAttempts(props: {
  ctx: Ctx
  session: Session
  agentID: string
  open: (session: Session, target: Target) => void
}) {
  const [project, setProject] = createSignal<Identity>()
  const [error, setError] = createSignal("")
  createEffect(() => {
    const session = props.session
    setProject(undefined)
    setError("")
    if (!session.location) return
    let active = true
    void resolvePanelProject(
      session.server.client,
      session.location.directory,
      props.ctx.signal,
      session.id,
    )
      .then((result) => {
        if (active) setProject(result)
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
      when={project()}
      fallback={
        <Show when={error()}>
          <p role="alert">Could not resolve project: {error()}</p>
        </Show>
      }
    >
      {(identity) => <AttemptRows {...props} project={identity()} />}
    </Show>
  )
}

function AttemptRows(props: {
  ctx: Ctx
  session: Session
  agentID: string
  project: Identity
  open: (session: Session, target: Target) => void
}) {
  const Ui = props.ctx.ui
  const transport = rpcStreamsTransport(
    () => props.session.server.client.rpc(Streams) as unknown as StreamsRpc,
    props.ctx.signal,
    { location: { directory: props.project.project } },
  )
  const filter = () => ({
    sessionID: props.session.id,
    projectDirectory: props.project.project,
    agentID: props.agentID,
  })
  const attempts = createStream(transport, agentAttemptsRef, () => ({
    filter: filter(),
    order: "newest",
    window: 10,
  }))
  const status = createStream(transport, agentAttemptStatusRef, () => ({
    filter: filter(),
    order: "name",
    window: 1,
  }))
  return (
    <Ui.SettingsRow
      title="Recorded attempts"
      description={
        <div style={{ "overflow-wrap": "anywhere" }}>
          <Show when={attempts.error()}>
            <span role="alert">Could not load attempts: {String(attempts.error()?.message)}</span>
          </Show>
          <Show when={status.error()}>
            <span role="alert">Could not load attempt index status.</span>
          </Show>
          <Show when={status.loaded() && !status.items().length}>
            <span role="alert">Attempt index is not initialized.</span>
          </Show>
          <Show when={status.loaded() && status.items()[0]?.state === "backfilling"}>
            Indexing earlier attempts…
          </Show>
          <Show
            when={
              status.loaded() &&
              status.items()[0]?.state === "ready" &&
              attempts.loaded() &&
              attempts.items().length === 0
            }
          >
            No recorded attempts for this agent.
          </Show>
          <For each={attempts.loaded() ? attempts.items() : []}>
            {(row) => (
              <div>
                <span>
                  {String(row.task_id)} · attempt {String(row.id)}
                </span>
                <Ui.Button
                  size="small"
                  onClick={() =>
                    props.open(props.session, {
                      projectDirectory: props.project.project,
                      projectID: props.project.projectID,
                      taskID: String(row.task_id),
                      attemptID: String(row.id),
                    })
                  }
                >
                  Open attempt trajectory
                </Ui.Button>
              </div>
            )}
          </For>
          <Show when={attempts.after() !== 0}>
            <Ui.Button size="small" onClick={() => attempts.slide(10)}>
              Older attempts
            </Ui.Button>
          </Show>
          <Show when={attempts.before() !== 0}>
            <Ui.Button size="small" onClick={() => attempts.slide(-10)}>
              Newer attempts
            </Ui.Button>
          </Show>
        </div>
      }
    />
  )
}

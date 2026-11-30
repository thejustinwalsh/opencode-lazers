import { Plugin, bindPlugin } from "@opencode/plugin/gui"
import { createEffect, createSignal, onCleanup, Show } from "solid-js"
import {
  Projects,
  type ProjectAgentInstructionOutcome,
  type ProjectAgentInstructionView,
} from "../../projects/contract.ts"
import { AgentAttempts } from "./attempts.tsx"
import { resolvePanelProject } from "../../panel-project.ts"
import { WorkerAgent } from "../../runner/worker-agent.ts"

type Ctx = Parameters<Plugin.Setup>[0]
type Session = ReturnType<Ctx["sessions"]["list"]>[number]
type Agent = { id: string; name: string; mode: string; instructions?: unknown }
type Draft = { text: string; revision: number; view: ProjectAgentInstructionView; dirty: boolean }

function savedDraft(
  result: ProjectAgentInstructionOutcome,
  latest: Draft | undefined,
  previous: Draft,
): Draft | undefined {
  const incoming = result.ok ? result.view : result.current
  if (incoming && latest && latest.revision > incoming.revision) return latest
  if (result.ok) {
    const saved = result.view.supplement ?? ""
    const text = latest && latest.text !== previous.text ? latest.text : saved
    return {
      text,
      revision: result.view.revision,
      view: result.view,
      dirty: text !== saved,
    }
  }
  if (result.current && latest)
    return { ...latest, revision: result.current.revision, view: result.current }
  return undefined
}

/** Drafts are window-local, never an alternative persistence authority. */
export function setupAgents(
  ctx: Ctx,
  selectedSession: () => Session | undefined = () => ctx.sessions.current(),
  openModels?: (session: Session, agentID: string) => void,
  focusAgent?: () => { sessionKey: string; agentID: string; nonce: string } | undefined,
  openAttempt?: (
    session: Session,
    target: { projectDirectory: string; projectID: string; taskID: string; attemptID: string },
  ) => void,
) {
  const drafts = new Map<string, Draft>()
  const [draftVersion, setDraftVersion] = createSignal(0)
  const statuses = new Map<
    string,
    {
      busy: ReturnType<typeof createSignal<boolean>>
      error: ReturnType<typeof createSignal<string>>
    }
  >()
  const statusFor = (key: string) => {
    let status = statuses.get(key)
    if (!status) {
      status = { busy: createSignal(false), error: createSignal("") }
      statuses.set(key, status)
    }
    return status
  }
  const storeDraft = (key: string, value: Draft) => {
    drafts.set(key, value)
    setDraftVersion((current) => current + 1)
  }
  const Ui = ctx.ui
  return bindPlugin(() => {
    const [project, setProject] = createSignal<{ key: string; code: string; directory: string }>()
    const [agents, setAgents] = createSignal<Agent[]>([])
    const [selected, setSelected] = createSignal("")
    const [draft, setDraft] = createSignal<Draft>()
    const [error, setError] = createSignal("")
    let epoch = 0
    let readEpoch = 0
    onCleanup(() => {
      epoch++
      readEpoch++
    })
    const session = selectedSession
    const identity = () => {
      const s = session()
      return s?.location ? JSON.stringify([s.server.id, project()?.key ?? "", selected()]) : ""
    }
    const busy = () => statusFor(identity()).busy[0]()
    const options = (directory: string) => ({
      location: { directory },
      signal: ctx.signal,
    })
    createEffect(() => {
      const s = session()
      const generation = ++readEpoch
      setProject(undefined)
      setAgents([])
      setSelected("")
      setDraft(undefined)
      setError("")
      if (!s?.location || s.server.connected === false) return
      void resolvePanelProject(s.server.client, s.location.directory, ctx.signal, s.id)
        .then(async ({ project: directory }) => {
          if (generation !== readEpoch) return
          const [status, inventory] = await Promise.all([
            s.server.client.rpc(Projects).setupStatus({ sessionID: s.id }, options(directory)),
            s.server.client.agent.list({ location: { directory } }, { signal: ctx.signal }),
          ])
          if (generation !== readEpoch) return
          if (!status.ok) return setError(status.message)
          setProject({ key: status.key, code: status.code, directory })
          setAgents(
            inventory.data.map((agent) => ({
              id: agent.id,
              name: agent.name,
              mode: agent.mode,
              instructions: agent.instructions,
            })),
          )
          setSelected(inventory.data[0]?.id ?? "")
        })
        .catch((cause) => {
          if (generation === readEpoch) setError(`Agents unavailable: ${String(cause)}`)
        })
    })
    createEffect(() => {
      const s = session()
      const p = project()
      const agentID = selected()
      const key = identity()
      const generation = ++epoch
      setDraft(drafts.get(key))
      setError("")
      if (!s?.location || !p || !agentID) return
      void s.server.client
        .rpc(Projects)
        .agentInstructions({ sessionID: s.id, key: p.key, agentID }, options(p.directory))
        .then((result) => {
          if (generation !== epoch) return
          if (!result.ok) return setError(result.message)
          const latest = drafts.get(key)
          if (!latest?.dirty && result.view.revision >= (latest?.revision ?? 0)) {
            storeDraft(key, {
              text: result.view.supplement ?? "",
              revision: result.view.revision,
              view: result.view,
              dirty: false,
            })
          }
          setDraft(drafts.get(key))
        })
        .catch((cause) => {
          if (generation === epoch) setError(`Could not load instructions: ${String(cause)}`)
        })
    })
    createEffect(() => {
      draftVersion()
      setDraft(drafts.get(identity()))
    })
    createEffect(() => {
      const target = focusAgent?.()
      const s = session()
      if (
        target &&
        s?.key === target.sessionKey &&
        agents().some((agent) => agent.id === target.agentID)
      )
        setSelected(target.agentID)
    })
    const update = (text: string) => {
      const current = draft()
      if (!current) return
      const next = { ...current, text, dirty: text !== (current.view.supplement ?? "") }
      storeDraft(identity(), next)
      setDraft(next)
    }
    const save = async (clear: boolean) => {
      const s = session(),
        p = project(),
        current = draft(),
        agentID = selected(),
        key = identity()
      if (!s?.location || !p || !current || busy()) return
      epoch++
      const text = clear ? "" : current.text
      const status = statusFor(key)
      status.busy[1](true)
      status.error[1]("")
      setError("")
      try {
        const result = await s.server.client.rpc(Projects).setAgentInstructions(
          {
            sessionID: s.id,
            key: p.key,
            agentID,
            expectedRevision: current.revision,
            instructions: clear ? null : text,
          },
          options(p.directory),
        )
        const next = savedDraft(result, drafts.get(key), current)
        if (next) {
          storeDraft(key, next)
          if (identity() === key) setDraft(next)
        }
        if (!result.ok) status.error[1](result.message)
      } catch (cause) {
        status.error[1](`Could not save instructions: ${String(cause)}`)
      } finally {
        status.busy[1](false)
      }
    }
    return (
      <Ui.SettingsSection title="Agents">
        <Ui.SettingsRow
          title={`Project: ${project()?.code ?? "Select a session"}`}
          description={project()?.directory ?? "Open a project session to configure agents."}
        />
        <Show when={agents().length}>
          <Ui.SettingsRow title="Native agent">
            <Ui.Select
              label="Native agent"
              value={selected()}
              options={agents().map((a) => ({ value: a.id, label: `${a.name} (${a.id})` }))}
              onChange={setSelected}
            />
          </Ui.SettingsRow>
          <Show when={Boolean(session()?.location && session() && selected() && openAttempt)}>
            <AgentAttempts
              ctx={ctx}
              session={session()!}
              agentID={selected()}
              open={openAttempt!}
            />
          </Show>
          <Ui.SettingsRow
            title="Related views"
            description="Models owns route configuration; Trajectory shows recorded attempts."
          >
            <div>
              <Ui.Button
                size="small"
                onClick={() => {
                  const s = session()
                  if (s) openModels?.(s, selected())
                }}
              >
                Models
              </Ui.Button>
            </div>
          </Ui.SettingsRow>
          <Show when={agents().find((a) => a.id === selected())}>
            {(agent) => (
              <Ui.SettingsRow
                title="Native registry definition"
                description={
                  <div>
                    <div>
                      {agent().id} · {agent().mode} ·{" "}
                      {(agent().mode === "all" || agent().mode === "subagent") &&
                      WorkerAgent.safeParse(agent().id).success
                        ? "Eligible as a scheduled worker"
                        : "Not eligible as a scheduled worker"}
                    </div>
                    <div>
                      OpenCode does not expose backing-file or configuration-layer provenance.
                    </div>
                    <Show when={agent().instructions}>
                      <pre style={{ "white-space": "pre-wrap", "overflow-wrap": "anywhere" }}>
                        {JSON.stringify(agent().instructions, null, 2)}
                      </pre>
                    </Show>
                  </div>
                }
              />
            )}
          </Show>
        </Show>
        <Show when={draft()}>
          {(value) => (
            <>
              <Ui.SettingsRow
                title="Packaged base"
                description={
                  <pre style={{ "white-space": "pre-wrap", "overflow-wrap": "anywhere" }}>
                    {value().view.packagedBase ?? "None"}
                  </pre>
                }
              />
              <Ui.SettingsRow
                title="Native system"
                description={
                  <div>
                    <p>{value().view.nativeProvenance.description}</p>
                    <pre style={{ "white-space": "pre-wrap", "overflow-wrap": "anywhere" }}>
                      {value().view.nativeSystem ?? "None"}
                    </pre>
                  </div>
                }
              />
              <Ui.SettingsRow
                title="Project supplement"
                description={
                  <textarea
                    aria-label="Project supplement"
                    rows={8}
                    style={{
                      width: "100%",
                      "max-width": "100%",
                      "font-family": "var(--font-family-mono, monospace)",
                    }}
                    value={value().text}
                    onInput={(event) => update(event.currentTarget.value)}
                  />
                }
              >
                <div>
                  <Ui.Button size="small" disabled={busy()} onClick={() => void save(false)}>
                    Save
                  </Ui.Button>
                  <Ui.Button size="small" disabled={busy()} onClick={() => void save(true)}>
                    Clear
                  </Ui.Button>
                </div>
              </Ui.SettingsRow>
              <Ui.SettingsRow
                title="Effective saved instructions"
                description={
                  <pre style={{ "white-space": "pre-wrap", "overflow-wrap": "anywhere" }}>
                    {value().view.effectiveInstructions}
                  </pre>
                }
              />
            </>
          )}
        </Show>
        <Show when={error()}>
          <p role="alert">{error()}</p>
        </Show>
        <Show when={statusFor(identity()).error[0]()}>
          {(message) => <p role="alert">{message()}</p>}
        </Show>
        <Show when={busy()}>
          <p role="status">Saving agent supplement…</p>
        </Show>
      </Ui.SettingsSection>
    )
  })
}

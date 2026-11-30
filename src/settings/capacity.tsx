import { Plugin, bindPlugin } from "@opencode/plugin/gui"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { Projects } from "../projects/contract.ts"
import { Streams } from "../streams/contract.ts"
import { createStream, rpcStreamsTransport, type StreamsRpc } from "../streams/gui.ts"
import { projectsRefs } from "../streams/sources/projects-ref.ts"

type Ctx = Parameters<Plugin.Setup>[0]
type Session = ReturnType<Ctx["sessions"]["list"]>[number]

export function setupCapacity(
  ctx: Ctx,
  selectedSession: () => Session | undefined = () => ctx.sessions.current(),
) {
  const Ui = ctx.ui
  const retained = new Map<
    string,
    {
      drafts: ReturnType<typeof createSignal<Record<string, string>>>
      busy: ReturnType<typeof createSignal<boolean>>
      error: ReturnType<typeof createSignal<string>>
    }
  >()
  const Capacity = (props: { session: Session }) => {
    const s = props.session
    const [project, setProject] = createSignal("")
    const [error, setError] = createSignal("")
    const identity = () => JSON.stringify([s.server.id, project()])
    const state = createMemo(() => {
      if (!project()) return undefined
      const key = identity()
      let found = retained.get(key)
      if (!found) {
        found = {
          drafts: createSignal<Record<string, string>>({}),
          busy: createSignal(false),
          error: createSignal(""),
        }
        retained.set(key, found)
      }
      return found
    })
    const drafts = () => state()?.drafts[0]() ?? {}
    const busy = () => state()?.busy[0]() ?? false
    let alive = true
    onCleanup(() => {
      alive = false
    })
    const setDrafts = (update: (all: Record<string, string>) => Record<string, string>) => {
      state()?.drafts[1](update)
    }
    const options = { location: { directory: s.location!.directory }, signal: ctx.signal }
    const rpc = () => s.server.client.rpc(Projects)
    const transport = rpcStreamsTransport(
      () => s.server.client.rpc(Streams) as unknown as StreamsRpc,
      ctx.signal,
      { location: options.location },
    )
    const stream = createStream(transport, projectsRefs.capacity, () => ({
      filter: { sessionID: s.id },
      order: "scope",
      window: 256,
    }))
    const globalSettings = createStream(transport, projectsRefs.global, () => ({
      filter: {},
      order: "key",
      window: 1,
    }))
    const rootDefault = () => {
      const settings = globalSettings.items()[0]?.settings
      if (!settings || typeof settings !== "object" || !("rootSlots" in settings)) return ""
      const value = settings.rootSlots
      return value == null ? "" : String(value)
    }
    createEffect(() => {
      void rpc()
        .setupStatus({ sessionID: s.id }, options)
        .then((outcome) => {
          if (!alive) return
          if (outcome.ok) setProject(outcome.key)
          else setError(outcome.message)
        })
        .catch((cause) => {
          if (alive) setError(String(cause))
        })
    })
    const write = async (key: string, call: () => Promise<{ ok: boolean; message?: string }>) => {
      const current = state()
      if (!current || current.busy[0]()) return false
      const submitted = current.drafts[0]()[key]
      current.busy[1](true)
      current.error[1]("")
      try {
        const result = await call()
        current.error[1](result.ok ? "" : (result.message ?? "Could not save capacity."))
        if (result.ok && current.drafts[0]()[key] === submitted)
          current.drafts[1]((all) => {
            const next = { ...all }
            delete next[key]
            return next
          })
        return result.ok
      } catch (cause) {
        current.error[1](`Could not save capacity: ${String(cause)}`)
        return false
      } finally {
        current.busy[1](false)
      }
    }
    const parse = (key: string): number | null | undefined => {
      const text = drafts()[key]?.trim()
      if (!text) return null
      const value = Number(text)
      if (!Number.isInteger(value) || value < 1) {
        setError("Enter a positive whole number.")
        return undefined
      }
      return value
    }
    return (
      <Ui.SettingsSection title="Delegated capacity">
        <p>Limits apply together. Lowering a limit lets admitted work finish.</p>
        <Show when={stream.error()}>
          <p role="alert">Capacity unavailable: {String(stream.error())}</p>
        </Show>
        <Show when={error()}>
          <p role="alert">{error()}</p>
        </Show>
        <Show when={state()?.error[0]()}>{(message) => <p role="alert">{message()}</p>}</Show>
        <Show when={busy()}>
          <p role="status">Saving capacity…</p>
        </Show>
        <Show when={project()} fallback={<p>Resolving project capacity…</p>}>
          <For
            each={stream
              .items()
              .filter((row) => row.scope_kind === "global" || row.project_key === project())}
          >
            {(row) => {
              const root = row.scope_kind === "root"
              const global = row.scope_kind === "global"
              const key = String(row.scope_id)
              const name = global ? "globalSlots" : "limit"
              const scope = global
                ? { kind: "global" as const }
                : { kind: "project" as const, key: project() }
              const save = () => {
                if (drafts()[key] === undefined) return
                const value = parse(key)
                if (value === undefined) return
                void write(key, () =>
                  root
                    ? rpc().setRootCapacity(
                        {
                          sessionID: s.id,
                          projectKey: project(),
                          rootKey: String(row.root_key),
                          limit: value,
                        },
                        options,
                      )
                    : rpc().setCapacitySetting({ sessionID: s.id, scope, name, value }, options),
                )
              }
              return (
                <Ui.SettingsRow
                  title={
                    global
                      ? "Global total"
                      : root
                        ? `Branch root: ${row.root_key}`
                        : "Project total"
                  }
                  description={
                    <div>
                      <div>
                        Configured: {String(row.configured_limit ?? "no ceiling")} ·{" "}
                        {String(row.configured_source)}
                        {row.inherited_from ? ` from ${row.inherited_from}` : ""}
                      </div>
                      <div>
                        Effective: {String(row.effective_limit ?? "no ceiling")} ·{" "}
                        {String(row.active)} active · {String(row.queued)} waiting
                        {row.limiting_scope ? ` · limited by ${row.limiting_scope}` : ""}
                      </div>
                      <Show when={row.over_limit}>
                        <div>Over limit: admitted work is finishing.</div>
                      </Show>
                      <Ui.TextInput
                        label={`Limit ${key}`}
                        value={
                          drafts()[key] ??
                          (row.configured_limit == null ? "" : String(row.configured_limit))
                        }
                        onInput={(value) => setDrafts((all) => ({ ...all, [key]: value }))}
                      />
                    </div>
                  }
                >
                  <div>
                    <Ui.Button size="small" disabled={busy()} onClick={save}>
                      Save
                    </Ui.Button>
                    <Show when={root}>
                      <Ui.Button
                        size="small"
                        onClick={() => {
                          void write(key, () =>
                            rpc().clearRootCapacity(
                              {
                                sessionID: s.id,
                                projectKey: project(),
                                rootKey: String(row.root_key),
                              },
                              options,
                            ),
                          )
                        }}
                      >
                        Inherit
                      </Ui.Button>
                    </Show>
                  </div>
                </Ui.SettingsRow>
              )
            }}
          </For>
          <Ui.SettingsRow
            title="Default branch-root limit"
            description="Empty clears the default; an empty root override means no root ceiling."
          >
            <div>
              <Ui.TextInput
                label="Default branch-root limit"
                value={drafts().rootDefault ?? rootDefault()}
                onInput={(value) => setDrafts((all) => ({ ...all, rootDefault: value }))}
              />
              <Ui.Button
                size="small"
                onClick={() => {
                  if (drafts().rootDefault === undefined) return
                  const value = parse("rootDefault")
                  if (value !== undefined)
                    void write("rootDefault", () =>
                      rpc().setCapacitySetting(
                        { sessionID: s.id, scope: { kind: "global" }, name: "rootSlots", value },
                        options,
                      ),
                    )
                }}
              >
                Save
              </Ui.Button>
            </div>
          </Ui.SettingsRow>
          <Ui.SettingsRow
            title="Set a branch-root override"
            description="Enter an absolute physical root. An empty limit explicitly removes the root ceiling; parent ceilings still apply."
          >
            <div>
              <Ui.TextInput
                label="Branch root path"
                value={drafts().newRoot ?? ""}
                onInput={(value) => setDrafts((all) => ({ ...all, newRoot: value }))}
              />
              <Ui.TextInput
                label="Branch root override"
                value={drafts().newLimit ?? ""}
                onInput={(value) => setDrafts((all) => ({ ...all, newLimit: value }))}
              />
              <Ui.Button
                size="small"
                onClick={() => {
                  const value = parse("newLimit")
                  const rootKey = drafts().newRoot?.trim()
                  if (value !== undefined && rootKey && project())
                    void write("newLimit", () =>
                      rpc().setRootCapacity(
                        { sessionID: s.id, projectKey: project(), rootKey, limit: value },
                        options,
                      ),
                    )
                  else if (!rootKey) setError("Enter an absolute branch-root path.")
                }}
              >
                Set override
              </Ui.Button>
            </div>
          </Ui.SettingsRow>
        </Show>
      </Ui.SettingsSection>
    )
  }
  return bindPlugin(() => (
    <Show when={selectedSession()?.location && selectedSession()} keyed>
      {(session) => <Capacity session={session} />}
    </Show>
  ))
}

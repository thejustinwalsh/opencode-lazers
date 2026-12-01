import { Plugin, bindPlugin } from "@opencode/plugin/gui"
import { createSignal, Show } from "solid-js"
import { SelectedProject } from "./selected-project.tsx"

type Ctx = Parameters<Plugin.Setup>[0]

/** A session selects the server and location on which canonical project RPCs run. */
export function setupSettingsSelection(ctx: Ctx) {
  const [key, setKey] = createSignal("")
  const session = () =>
    ctx.sessions.list().find((item) => item.key === key()) ?? ctx.sessions.current()
  const Selector = bindPlugin(() => {
    const Ui = ctx.ui
    return (
      <Ui.SettingsSection title="Selected project">
        <Ui.SettingsRow
          title="Server and project session"
          description="Open a session in the project to configure its canonical settings."
        >
          <Show when={ctx.sessions.list().length}>
            <Ui.Select
              label="Settings project session"
              placeholder="Select a session"
              value={encodeURIComponent(session()?.key ?? "") || undefined}
              options={ctx.sessions.list().map((item) => ({
                // OpenCode's Select uses the option value in a CSS selector.
                value: encodeURIComponent(item.key),
                label: `${item.server.id} · ${item.location?.directory ?? "location unavailable"}`,
              }))}
              onChange={(value) => setKey(decodeURIComponent(value))}
            />
          </Show>
        </Ui.SettingsRow>
        <Show when={session()?.location && session()} keyed>
          {(selected) => <SelectedProject ctx={ctx} session={selected} />}
        </Show>
      </Ui.SettingsSection>
    )
  })
  return { session, Selector, selectSession: setKey }
}

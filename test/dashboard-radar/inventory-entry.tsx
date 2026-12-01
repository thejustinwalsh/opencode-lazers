import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import { RadarSurface } from "../../src/radar/panel.tsx"
import type { RadarConnection, RadarSurfaceView } from "../../src/radar/surface-binding.ts"
import { dashboardRadarView, type RadarView } from "../../src/radar/view-preferences.ts"
import { createTestUI } from "../models-panel/fixtures/dom-host.ts"

export function mount(
  container: HTMLElement,
  initial: RadarConnection,
  saved?: Partial<RadarView>,
  openWorker?: (sessionID: string, owner?: string) => void,
) {
  const [connection, setConnection] = createSignal(initial)
  const [visible, setVisible] = createSignal(true)
  const [preferences, setPreferences] = createSignal(dashboardRadarView(saved))
  const update = (patch: Partial<RadarView>) =>
    setPreferences((value) => dashboardRadarView({ ...value, ...patch }))
  const view = () => preferences().view as RadarSurfaceView
  const dispose = render(
    () => (
      <RadarSurface
        ctx={{ ui: createTestUI(), appearance: { font: () => "monospace" } } as never}
        binding={{
          connection,
          visible,
          ready: () => true,
          online: () => true,
          error: () => undefined,
          preferences: { value: preferences, view, changeView: (view) => update({ view }), update },
          navigation: { openWorker },
        }}
      />
    ),
    container,
  )
  return { dispose, preferences, setVisible, setConnection, update }
}

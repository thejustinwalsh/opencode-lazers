import { createComponent } from "solid-js"
import { render } from "solid-js/web"
import { RadarMonitorView } from "../../src/radar/monitor-view.tsx"
import { createTestUI } from "../models-panel/fixtures/dom-host.ts"
import { mockupFlowLive } from "../radar/flow-fixture.ts"

export function mount(container: HTMLElement, slides: Array<[string, number]>) {
  const page = (name: string) => ({
    visible: 40,
    before: 0,
    after: 12,
    slide: (delta: number) => slides.push([name, delta]),
  })
  return render(
    () =>
      createComponent(RadarMonitorView, {
        ui: createTestUI() as never,
        data: () => ({
          key: "test",
          live: {
            ...mockupFlowLive(Date.now()),
            scope: { kind: "project", sessionID: "arch" },
            observedAt: Date.now(),
          } as never,
          loading: false,
          stale: false,
          error: "",
          connection: "connected",
          selectedSessionID: null,
          inventory: { sessions: page("sessions"), assignments: page("assignments") },
        }),
        view: "monitor",
        scope: { kind: "project", sessionID: "arch" },
        anchorSessionID: "arch",
        includeUnmanagedSessions: false,
        monoFont: "monospace",
        details: { open: false, size: 0.5 },
        onDetailsChange: () => {},
        onScopeChange: () => {},
        onSelectSession: () => {},
        onView: () => {},
        showIdle: true,
        onShowIdleChange: () => {},
      }),
    container,
  )
}

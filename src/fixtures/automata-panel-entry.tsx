import { mountPanel } from "../../website/demo/src/host.tsx"
import { setupAutomataPanel } from "../automata/panel.tsx"

type Handlers = Record<string, Record<string, (input: never) => unknown>>

/** The real Automata panel on the website demo's stand-in host, over the given RPC handlers. */
export function mountAutomata(
  container: HTMLElement,
  input: {
    project: { canonical: string; id: string }
    rpc: Handlers
    openTask?: (target: { taskID: string }) => void
    selected?: string
  },
) {
  let emit: ((type: string, data: unknown) => void) | undefined
  const mounted = mountPanel(
    {
      panelID: "automata",
      tabTitle: "Automata",
      project: input.project,
      setup: (ctx) =>
        setupAutomataPanel(ctx, { openTask: (_session, target) => input.openTask?.(target) }),
      rpc: () => input.rpc,
      changed: (_data: undefined, send) => {
        emit = send
      },
      reads: () => [],
      ...(input.selected
        ? {
            stores: {
              automataView: {
                projects: {
                  [input.project.canonical]: {
                    selectedID: input.selected,
                    archived: false,
                    open: true,
                    size: 0.7,
                  },
                },
              },
            },
          }
        : {}),
    },
    container,
    () => undefined,
  )
  mounted.changed(undefined)
  return {
    dispose: mounted.dispose,
    streamChanged: (stream: string, seq: number) =>
      emit?.("rpc.lazers.streams.changed", { stream, seq }),
  }
}

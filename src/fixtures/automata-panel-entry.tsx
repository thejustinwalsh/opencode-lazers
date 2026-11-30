import { createSignal } from "solid-js"
import { mountPanel } from "../../website/demo/src/host.tsx"
import { openLink, type LinkTarget } from "../automata/navigation.ts"
import { setupAutomataPanel } from "../automata/panel.tsx"
import type { AutomataContext } from "../automata/panel-shared.tsx"

type Handlers = Record<string, Record<string, (input: never) => unknown>>

/** The real Automata panel on the website demo's stand-in host, over the given RPC handlers. */
export function mountAutomata(
  container: HTMLElement,
  input: {
    project: { canonical: string; id: string }
    rpc: Handlers
    openTask?: (target: { taskID: string; projectDirectory: string }) => void
    openPlanning?: (planningID: string) => void
    selected?: string
    local?: boolean
    desktop?: AutomataContext["desktop"]
    copy?: (text: string) => Promise<void>
  },
) {
  const [local, setLocal] = createSignal(input.local)
  let emit: ((type: string, data: unknown) => void) | undefined
  const mounted = mountPanel(
    {
      panelID: "automata",
      tabTitle: "Automata",
      project: input.project,
      setup: (ctx) => {
        const host = ctx as AutomataContext
        const server = host.servers.get("demo")
        if (server) Object.defineProperty(server, "local", { configurable: true, get: local })
        if (input.desktop) Object.defineProperty(ctx, "desktop", { value: input.desktop })
        if (input.copy)
          Object.defineProperty(ctx, "system", { value: { ...host.system, copy: input.copy } })
        return setupAutomataPanel(ctx, {
          openTask: (_session, target) => input.openTask?.(target),
          openPlanning: (_session, planningID) => input.openPlanning?.(planningID),
        })
      },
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
    setLocal,
    streamChanged: (stream: string, seq: number) =>
      emit?.("rpc.lazers.streams.changed", { stream, seq }),
  }
}

/** A link opened from one project's panel over a tab strip that lists sessions as the host reads them. */
export function navigate(target: LinkTarget, from: { project: string }) {
  type Session = { id: string; server: { id: string }; location?: { directory: string } }
  const current: Session = {
    id: "ses_here",
    server: { id: "s" },
    location: { directory: from.project },
  }
  const [listed, setListed] = createSignal<readonly Session[]>([current])
  const calls: unknown[] = []
  const abort = new AbortController()
  openLink(
    {
      sessions: { list: listed },
      tabs: { open: (session) => calls.push(["tab", session.id]) },
      signal: abort.signal,
    },
    { session: current, project: from.project },
    target,
    {
      openTask: (session, task) => calls.push(["task", session.id, task]),
      openPlanning: (session, id) => calls.push(["planning", session.id, id]),
    },
  )
  return { calls, list: (session: Session) => setListed([current, session]), abort }
}

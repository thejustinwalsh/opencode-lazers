import { createSignal, onCleanup } from "solid-js"
import { render } from "solid-js/web"
import { mountPanel } from "../../website/demo/src/host.tsx"
import { createUi } from "../../website/demo/src/ui.tsx"
import { openLink, type LinkTarget } from "../automata/navigation.ts"
import { setupAutomataPanel } from "../automata/panel.tsx"
import type { AutomataContext, AutomataUi, Connection } from "../automata/panel-shared.tsx"
import { DashboardAutomataPanel } from "../automata/dashboard-panel.tsx"
import { createDashboardContext } from "../dashboard/context.ts"
import type { OperatorScope } from "../projects/operator-contract.ts"
import type { AutomataView } from "../automata/panel-stores.ts"
import { dashboardNavigation } from "../dashboard/navigation.ts"

type Handlers = Record<string, Record<string, (input: never) => unknown>>

/** The actual sessionless Dashboard surface without a PanelContext. */
export function mountDashboardAutomata(
  container: HTMLElement,
  input: {
    scope: OperatorScope
    rpc: Handlers
    createDirectory?: string
    openSession?: (sessionID: string, directory: string | undefined) => void
    navigation?: {
      get(sessionID: string): Promise<{ location: { directory: string } }>
      open(server: string, sessionID: string, focus: boolean): void
      dismiss(): void
    }
    openLink?: (target: LinkTarget) => void
  },
) {
  const [active, setActive] = createSignal(true)
  const [scope, setScope] = createSignal(input.scope)
  const [preferences, update] = createSignal<AutomataView>({
    selectedID: null,
    archived: false,
    open: false,
    size: 0.7,
  })
  const listeners = new Set<(change: { stream: string; seq: number }) => void>()
  const events = {
    subscribe: (_event: string, { signal }: { signal: AbortSignal }) => ({
      async *[Symbol.asyncIterator]() {
        const queue: { stream: string; seq: number }[] = []
        let wake: (() => void) | undefined
        const receive = (change: { stream: string; seq: number }) => {
          queue.push(change)
          wake?.()
        }
        const stop = () => wake?.()
        listeners.add(receive)
        signal.addEventListener("abort", stop, { once: true })
        try {
          while (!signal.aborted) {
            const change = queue.shift()
            if (change) yield { data: change }
            else
              await new Promise<void>((resolve) => {
                wake = resolve
              })
          }
        } finally {
          listeners.delete(receive)
          signal.removeEventListener("abort", stop)
        }
      },
    }),
  }
  const makeClient = () =>
    ({
      rpc: (contract: { id: string }) => ({
        ...Object.fromEntries(
          Object.entries(input.rpc[contract.id]!).map(([method, handler]) => [
            method,
            async (request: never, options: never) =>
              (handler as (input: never, opts: never) => unknown)(request, options),
          ]),
        ),
        events,
      }),
    }) as unknown as Connection["client"]
  const [client, setClient] = createSignal(makeClient())
  const ctx = {
    ui: createUi(),
    dialogs: { confirm: async () => true },
    servers: { get: () => ({ client: client(), local: false }) },
    system: { copy: async () => {} },
  } as unknown as AutomataUi
  const dispose = render(() => {
    const abort = new AbortController()
    onCleanup(() => abort.abort())
    const dashboard = createDashboardContext({
      client,
      signal: abort.signal,
      preferences: {} as never,
    })
    const navigation = input.navigation
      ? dashboardNavigation(
          {
            tabs: {
              open: (ref: { server: string; id: string }, options: { focus: boolean }) =>
                input.navigation!.open(ref.server, ref.id, options.focus),
            },
            toast: { show: () => {} },
          } as never,
          () => "fixture",
          {
            session: {
              get: ({ sessionID }: { sessionID: string }) => input.navigation!.get(sessionID),
            },
          } as never,
          abort.signal,
          {} as never,
          () => input.navigation!.dismiss(),
        )
      : undefined
    const directory = input.createDirectory
    const create = input.scope.coverage.projects.find((project) =>
      project.checkouts.some((checkout) => checkout.directory === directory),
    )
    return (
      <DashboardAutomataPanel
        ctx={ctx}
        dashboard={dashboard}
        client={client}
        server={() => "fixture"}
        target={() => ({ kind: "all" })}
        scope={scope}
        active={active}
        connected={() => true}
        preferences={preferences}
        savePreferences={(change) => update((previous) => ({ ...previous, ...change }))}
        createTarget={() =>
          create && directory ? { kind: "project", key: create.key, directory } : undefined
        }
        openSession={(id, directory) =>
          navigation ? void navigation.open(id, directory) : input.openSession?.(id, directory)
        }
        openLink={(target) => input.openLink?.(target)}
      />
    )
  }, container)
  return {
    dispose,
    setActive,
    setScope,
    replaceClient: () => setClient(makeClient()),
    preferences,
    streamChanged: (stream: string, seq: number) => {
      for (const notify of listeners) notify({ stream, seq })
    },
  }
}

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

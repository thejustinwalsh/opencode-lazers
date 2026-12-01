import { Show, createMemo, on, onCleanup } from "solid-js"
import { unwrap } from "solid-js/store"
import { createDashboardContext, type DashboardContext } from "../dashboard/context.ts"
import type { OperatorScope, OperatorTarget } from "../projects/operator-contract.ts"
import { Streams } from "../streams/contract.ts"
import { rpcStreamsTransport, type StreamsRpc } from "../streams/gui.ts"
import type { LinkTarget } from "./navigation.ts"
import { AutomataBody } from "./panel.tsx"
import type { AutomataUi, Connection } from "./panel-shared.tsx"
import type { AutomataView } from "./panel-stores.ts"

type ProjectTarget = Extract<OperatorTarget, { kind: "project" }> & { directory: string }
type Source = {
  client: Connection["client"]
  server: string
  target: OperatorTarget
  datastore?: string
}

type Options = {
  ctx: AutomataUi
  dashboard: DashboardContext
  client(): Connection["client"]
  server(): string
  target(): OperatorTarget
  /** Current server scope, resolved by the Dashboard, not by the visible conversation. */
  scope(): OperatorScope | undefined
  active(): boolean
  connected(): boolean
  preferences(): AutomataView
  savePreferences(change: Partial<AutomataView>): void
  /** Explicit create destination even while All Projects are being observed. */
  createTarget(): ProjectTarget | undefined
  openSession(sessionID: string, directory: string | undefined, signal: AbortSignal): void
  openLink(target: LinkTarget, signal: AbortSignal): void
}

function transport(client: Source["client"], target: OperatorTarget, signal: AbortSignal) {
  const rpc = client.rpc(Streams)
  return rpcStreamsTransport(
    () => ({
      open: (input, options) => rpc.openOperator({ ...input, target }, options),
      slide: rpc.slide,
      seek: rpc.seek,
      read: rpc.read,
      touch: rpc.touch,
      close: rpc.close,
      events: rpc.events as unknown as StreamsRpc["events"],
    }),
    signal,
  )
}

/** The same Automata body, with explicit project scope, activity and Dashboard navigation. */
// fallow-ignore-next-line unused-export -- consumed by LZ333
export function DashboardAutomataPanel(props: Options) {
  const source = createMemo(
    (): Source => ({
      client: unwrap(props.client()),
      server: props.server(),
      target: props.target(),
      datastore: props.scope()?.coverage.datastore.id,
    }),
    undefined,
    {
      equals: (a, b) =>
        a.client === b.client &&
        a.server === b.server &&
        a.datastore === b.datastore &&
        JSON.stringify(a.target) === JSON.stringify(b.target),
    },
  )
  return (
    <div class="lz-automata">
      <Show when={source()} keyed>
        {(binding) => <DashboardAutomataBody options={props} source={binding} />}
      </Show>
    </div>
  )
}

function DashboardAutomataBody(props: { options: Options; source: Source }) {
  const { options, source } = props
  const activity = createMemo(
    on(options.active, (active) => {
      const lifetime = new AbortController()
      onCleanup(() => lifetime.abort())
      if (!active) lifetime.abort()
      return lifetime.signal
    }),
  )
  const connection = (target: OperatorTarget, owner?: ProjectTarget): Connection => {
    let opened: { signal: AbortSignal; transport: Connection["transport"] } | undefined
    return {
      client: source.client,
      server: source.server,
      project: owner?.directory ?? "",
      ownerKey: owner?.key,
      get transport() {
        const signal = activity()
        if (opened?.signal !== signal)
          opened = { signal, transport: transport(source.client, target, signal) }
        return opened.transport
      },
      active: options.active,
      signal: activity,
      invoke: owner
        ? async (run) => {
            const signal = activity()
            signal.throwIfAborted()
            const dashboard = createDashboardContext({
              client: () => unwrap(options.client()),
              signal,
              preferences: options.dashboard.preferences.value(),
            })
            return dashboard.navigation.withOwner(owner, async (client, at) => {
              if (client !== source.client)
                throw new Error("The Automata server connection changed.")
              const result = await run(client, { operator: owner }, at)
              signal.throwIfAborted()
              return result
            })
          }
        : undefined,
    }
  }
  const roots = connection(source.target)
  const owner = (directory: string) => {
    const scope = options.scope()
    if (!scope) return undefined
    const project = options.dashboard.navigation.targetForRow(scope, {
      project_directory: directory,
    })
    return connection(project, { ...project, directory })
  }
  return (
    <AutomataBody
      ctx={options.ctx}
      connection={roots}
      owner={(directory) => {
        if (!options.scope()?.directories.includes(directory)) return undefined
        return owner(directory)
      }}
      createOwner={() => {
        const target = options.createTarget()
        return target && options.scope()?.directories.includes(target.directory)
          ? connection(target, target)
          : undefined
      }}
      projectLabel={(directory) =>
        options
          .scope()
          ?.coverage.projects.find((project) =>
            project.checkouts.some((checkout) => checkout.directory === directory),
          )?.name
      }
      preferences={options.preferences}
      savePreferences={options.savePreferences}
      connected={options.connected}
      openSession={(id, directory) => {
        if (options.active() && id) options.openSession(id, directory, activity())
      }}
      openLink={(target) => {
        if (options.active()) options.openLink(target, activity())
      }}
    />
  )
}

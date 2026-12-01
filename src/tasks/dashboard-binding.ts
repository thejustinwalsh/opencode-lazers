import type { OpenCodeClient } from "@opencode/client/promise"
import { createMemo, createSignal, type Accessor } from "solid-js"
import { unwrap } from "solid-js/store"
import type { DashboardContext } from "../dashboard/context.ts"
import type { OperatorScope } from "../projects/operator-access.ts"
import { Streams } from "../streams/contract.ts"
import { readWindow, rpcStreamsTransport, type StreamsRpc } from "../streams/gui.ts"
import { Tasks, type TaskStartSource, type TaskStartSourceRequired } from "./contract.ts"
import { taskChanges } from "./events.ts"
import { initialTaskView, type TaskContext } from "./panel.tsx"
import { normalizeTaskStateSelection } from "./state-selection.ts"
import type { TasksBinding } from "./surface-binding.ts"

const clientIDs = new WeakMap<object, number>()
let nextClientID = 0
function clientID(client: object) {
  if (!clientIDs.has(client)) clientIDs.set(client, ++nextClientID)
  return clientIDs.get(client)!
}

/** Bind the complete Tasks surface to one authenticated server's registered-project scope. */
export function createDashboardTasksBinding(input: {
  client: Accessor<OpenCodeClient>
  server: Accessor<string>
  /** Optional explicit observation endpoint on a server with no default LAZERS location. */
  observationDirectory?: Accessor<string | undefined>
  scope: Accessor<OperatorScope | undefined>
  visible: Accessor<boolean>
  online: Accessor<boolean>
  error: Accessor<unknown>
  dashboard: DashboardContext
  store: TaskContext["stores"]["dashboardTaskView"]
  navigation: TasksBinding["navigation"]
}): TasksBinding {
  const selected = createMemo(() => {
    const scope = input.scope()
    return scope
      ? {
          scope,
          client: unwrap(input.client()),
          observationDirectory: input.observationDirectory?.(),
          preferenceKey: JSON.stringify([
            input.server(),
            scope.coverage.datastore.id,
            scope.target,
          ]),
        }
      : undefined
  })
  const [pending, setPending] = createSignal<TaskStartSourceRequired & { taskID: string }>()
  let reply: ((source?: TaskStartSource) => void) | undefined
  const finish = (source?: TaskStartSource) => {
    const resolve = reply
    reply = undefined
    setPending(undefined)
    resolve?.(source)
  }
  const initial = { ...initialTaskView, scope: "project" as const }
  const binding: TasksBinding = {
    visible: input.visible,
    ready: () => Boolean(selected() && input.store.ready()),
    online: input.online,
    error: input.error,
    key: () => {
      const value = selected()
      return value
        ? JSON.stringify([
            value.preferenceKey,
            clientID(value.client),
            [...value.scope.directories].sort(),
            value.observationDirectory,
          ])
        : ""
    },
    preferences: {
      value: () => {
        const value = selected()
        return value ? (input.store.value.views[value.preferenceKey] ?? initial) : initial
      },
      update: (change) => {
        const value = selected()
        if (!value) return
        input.store.update((draft) => {
          const view = {
            ...(draft.views[value.preferenceKey] ?? initial),
            ...change,
            scope: "project" as const,
          }
          if (view.anchorTaskID === undefined) delete view.anchorTaskID
          draft.views[value.preferenceKey] = view
        })
      },
      states: () => {
        const value = selected()
        return value ? input.store.value.states[value.preferenceKey] : undefined
      },
      setStates: (states) => {
        const value = selected()
        if (value)
          input.store.update((draft) => {
            draft.states[value.preferenceKey] = normalizeTaskStateSelection(states)
          })
      },
    },
    sessionScope: false,
    sourceChoice: {
      pending,
      choose: (source) => {
        if (pending()?.choices.some((choice) => JSON.stringify(choice) === JSON.stringify(source)))
          finish(source)
      },
      cancel: () => finish(),
    },
    connect: (signal) => {
      const value = selected()
      if (!value) throw new Error("The Dashboard scope is unavailable")
      const key = binding.key()
      const assertCurrent = () => {
        signal.throwIfAborted()
        if (binding.key() !== key || !input.visible())
          throw new Error("The Dashboard connection changed")
      }
      const rpc = value.client.rpc(Streams)
      const transport = (lifetime: AbortSignal) =>
        rpcStreamsTransport(
          () =>
            ({
              ...rpc,
              open: (
                request: Parameters<StreamsRpc["open"]>[0],
                options: Parameters<StreamsRpc["open"]>[1],
              ) => rpc.openOperator({ ...request, target: value.scope.target }, options),
            }) as unknown as StreamsRpc,
          lifetime,
          value.observationDirectory ? { location: { directory: value.observationDirectory } } : {},
        )
      const streams = transport(signal)
      return {
        key,
        directories: value.scope.directories,
        streams,
        read: (readSignal) => (source, options) =>
          readWindow(transport(AbortSignal.any([signal, readSignal])), source, options),
        start: async (request, startSignal) => {
          const assertStart = () => {
            startSignal.throwIfAborted()
            assertCurrent()
          }
          assertStart()
          // Read the owner from the same authorized scope, not the Dashboard's selected endpoint.
          const rows = await readWindow(streams, taskOwnerSource, {
            filter: { task: request.taskID },
            order: "task",
            window: 1,
          })
          assertStart()
          const row = rows[0]
          if (!row) throw new Error("Task is not available in this Dashboard scope")
          const target = input.dashboard.navigation.targetForRow(value.scope, row)
          const start = (source?: TaskStartSource) =>
            input.dashboard.navigation.withOwner(
              target,
              (client, options) => {
                assertStart()
                if (unwrap(client) !== value.client)
                  throw new Error("The server connection changed")
                return client.rpc(Tasks).startOperator(
                  {
                    target: { ...target, directory: String(row.project_directory) },
                    taskID: request.taskID,
                    revision: request.revision,
                    ...(source ? { source } : {}),
                  },
                  { ...options, signal: AbortSignal.any([signal, startSignal, options.signal]) },
                )
              },
              AbortSignal.any([signal, startSignal]),
            )
          const result = await start()
          assertStart()
          if (result.status !== "source_required") return result
          const source = await new Promise<TaskStartSource | undefined>((resolve) => {
            const cancel = () => {
              if (reply === settle) finish()
            }
            const settle = (choice?: TaskStartSource) => {
              startSignal.removeEventListener("abort", cancel)
              signal.removeEventListener("abort", cancel)
              resolve(choice)
            }
            reply = settle
            setPending({ ...result, taskID: request.taskID })
            startSignal.addEventListener("abort", cancel, { once: true })
            signal.addEventListener("abort", cancel, { once: true })
            if (startSignal.aborted || signal.aborted) cancel()
          })
          assertStart()
          if (!source) throw new Error("Start cancelled")
          const started = await start(source)
          assertStart()
          if (started.status === "source_required") throw new Error(started.reason)
          return started
        },
        changes: (changeSignal) =>
          taskChanges(value.client.event, value.scope.directories, changeSignal),
        online: input.online,
        close: () => finish(),
      }
    },
    navigation: input.navigation,
  }
  return binding
}

// The existing detail projection carries canonical task ownership without loading the task body.
import { taskDetailRef as taskOwnerSource } from "../streams/sources/tasks-ref.ts"

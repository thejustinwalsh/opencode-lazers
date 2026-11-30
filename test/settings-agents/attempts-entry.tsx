import type { JSX } from "solid-js"
import { render } from "solid-js/web"
import { AgentAttempts } from "../../src/agents/gui/attempts.tsx"
import {
  agentAttemptColumns,
  agentAttemptStatusColumns,
} from "../../src/streams/sources/trajectory-agent-attempts-ref.ts"
import { frameSize, writeFrame } from "../../src/streams/frame.ts"
import { mountTrajectory } from "./trajectory-entry.ts"
import { rpcStreamsTransport, type StreamsRpc } from "../../src/streams/gui.ts"

export function mountAttempts(
  root: HTMLElement,
  rows: Record<string, unknown>[],
  indexState = "ready",
  live?: { rpc: Omit<StreamsRpc, "events">; projectDirectory: string },
) {
  const streams = new Map<string, string>()
  let seq = 0
  const frame = (source: string) => {
    const status = source === "trajectory.agent-attempt-status"
    const columns = status ? agentAttemptStatusColumns : agentAttemptColumns
    const records: Record<string, unknown>[] = status
      ? [{ name: "trajectory-attempt-agent", state: indexState }]
      : rows
    const cells = records.map((row) => Object.keys(columns).map((key) => row[key] ?? null))
    const bytes = new Uint8Array(frameSize(columns, cells))
    writeFrame(
      bytes.buffer,
      0,
      columns,
      { revision: ++seq, count: cells.length, before: 0, after: 0 },
      cells,
    )
    return { seq, data: btoa(String.fromCharCode(...bytes)) }
  }
  const mock = {
    open: async (input: { stream: string; source: string }) => {
      streams.set(input.stream, input.source)
      return frame(input.source)
    },
    read: async (input: { stream: string }) => frame(streams.get(input.stream)!),
    close: async () => ({}),
    touch: async () => ({ alive: true }),
    events: {
      subscribe: (_name: string, options: { signal: AbortSignal }) => ({
        async *[Symbol.asyncIterator]() {
          await new Promise<void>((resolve) =>
            options.signal.addEventListener("abort", () => resolve(), { once: true }),
          )
        },
      }),
    },
  }
  const rpc = live ? { ...live.rpc, events: mock.events } : mock
  const projectDirectory = live?.projectDirectory ?? "/project"
  const signal = new AbortController().signal
  const model = mountTrajectory(
    undefined,
    "project",
    live && {
      projectDirectory,
      transport: rpcStreamsTransport(() => rpc as StreamsRpc, signal),
    },
  )
  const client = {
    rpc: () => rpc,
    project: { list: async () => [{ id: "project", canonical: projectDirectory }] },
  }
  const session = {
    id: "s",
    server: { id: "server", client },
    location: { directory: projectDirectory },
  }
  const ctx = {
    signal,
    ui: {
      SettingsRow: (props: { title: JSX.Element; description?: JSX.Element }) => (
        <section>
          <h2>{props.title}</h2>
          {props.description}
        </section>
      ),
      Button: (props: { children: JSX.Element; onClick(): void }) => (
        <button onClick={props.onClick}>{props.children}</button>
      ),
    },
  }
  const dispose = render(
    () => (
      <AgentAttempts
        ctx={ctx as never}
        session={session as never}
        agentID="custom"
        open={(_session, target) =>
          model.model.selectTarget({
            ...target,
            reference: target.taskID,
            requestID: crypto.randomUUID(),
          })
        }
      />
    ),
    root,
  )
  return {
    model: model.model,
    dispose() {
      dispose()
      model.dispose()
    },
  }
}

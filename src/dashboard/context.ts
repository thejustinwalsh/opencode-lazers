import type { OpenCodeClient } from "@opencode/client/promise"
import { createMemo } from "solid-js"
import type { FlowSelection } from "../radar/flow-model.ts"
import type { OperatorProject, OperatorScope, OperatorTarget } from "../projects/operator-access.ts"
import { Streams, type StreamAnchorInput, type StreamFrame } from "../streams/contract.ts"
import {
  createStream,
  readWindow,
  rpcStreamsTransport,
  type GuiStream,
  type GuiStreamOptions,
  type StreamsRpc,
  type StreamsTransport,
} from "../streams/gui.ts"
import type { Columns } from "../streams/frame.ts"
import type { SourceRef } from "../streams/source.ts"
import { taskActivityRef } from "../streams/sources/tasks-ref.ts"

export type DashboardPreferences = {
  split: number
  selected: string
  detailOpen: boolean
  detailSize: number
  flow: FlowSelection
}

export type DashboardOwnerOptions = {
  signal: AbortSignal
  location: { directory: string }
}

type OperatorOpenInput = {
  stream: string
  source: string
  filter: unknown
  order: string
  window: number
  anchor?: StreamAnchorInput
  target: OperatorTarget
}

type DashboardStreamsRpc = StreamsRpc & {
  openOperator(input: OperatorOpenInput, options: { signal: AbortSignal }): Promise<StreamFrame>
  operatorScope(
    input: { target?: OperatorTarget },
    options: { signal: AbortSignal; location?: { directory: string } },
  ): Promise<OperatorScope>
}

export type DashboardContext = {
  /** The one registered-project view represented by this server-client connection. */
  scope(target?: OperatorTarget): Promise<OperatorScope>
  sources: {
    transport(target: OperatorTarget, signal: AbortSignal): StreamsTransport
    stream<F, C extends Columns>(
      target: OperatorTarget,
      source: SourceRef<F, C>,
      options: () => GuiStreamOptions<F>,
    ): GuiStream<C>
    read<F, C extends Columns>(
      target: OperatorTarget,
      source: SourceRef<F, C>,
      options: GuiStreamOptions<F>,
    ): Promise<Array<Record<string, unknown>>>
  }
  /** Stored task activity, kept on the Tasks stream and its normal keyset window. */
  activity: {
    stream(
      target: OperatorTarget,
      task: string,
      plan: string,
      window?: number,
    ): GuiStream<typeof taskActivityRef.columns>
    read(
      target: OperatorTarget,
      task: string,
      plan: string,
      window?: number,
    ): Promise<Array<Record<string, unknown>>>
  }
  preferences: {
    value(): Readonly<DashboardPreferences>
    update(patch: Partial<DashboardPreferences>): void
  }
  navigation: {
    /** Resolve a visible project's row directory to its registered key and exact checkout. */
    targetForRow(
      scope: OperatorScope,
      row: Record<string, unknown>,
    ): OperatorTarget & {
      kind: "project"
    }
    /** A link may be stored under a run in one project and navigate to another. */
    targetForLink(
      scope: OperatorScope,
      row: Record<string, unknown>,
    ): OperatorTarget & { kind: "project" }
    /** Route an existing server operation to a loaded checkout; unloaded targets are never booted. */
    withOwner<T>(
      target: OperatorTarget & { kind: "project" },
      operation: (client: OpenCodeClient, options: DashboardOwnerOptions) => Promise<T>,
      callerSignal?: AbortSignal,
    ): Promise<T>
    owner(scope: OperatorScope, target: OperatorTarget & { kind: "project" }): OperatorProject
  }
}

function dashboardStreams(
  client: OpenCodeClient,
  target: OperatorTarget,
  signal: AbortSignal,
  directory?: string,
  canClose?: () => boolean,
  admit?: () => Promise<boolean>,
) {
  const rpc = client.rpc(Streams)
  return rpcStreamsTransport(
    () =>
      ({
        ...rpc,
        open: (
          request: Parameters<StreamsRpc["open"]>[0],
          options: Parameters<StreamsRpc["open"]>[1],
        ) => rpc.openOperator({ ...request, target }, options),
      }) as unknown as StreamsRpc,
    signal,
    { ...(directory ? { location: { directory } } : {}), canClose, admit },
  )
}

export function dashboardTargetForRow(
  scope: OperatorScope,
  row: Record<string, unknown>,
): OperatorTarget & { kind: "project" } {
  return targetForDirectory(scope, row.project_directory)
}

function targetForDirectory(
  scope: OperatorScope,
  directory: unknown,
): OperatorTarget & { kind: "project" } {
  if (typeof directory !== "string" || !scope.directories.includes(directory))
    throw new Error("That row is outside the registered Dashboard scope.")
  const project = scope.coverage.projects.find((candidate) =>
    candidate.checkouts.some((checkout) => checkout.directory === directory),
  )
  if (!project) throw new Error("That row is outside the registered Dashboard scope.")
  return { kind: "project", key: project.key, directory }
}

function loadedCheckout(project: OperatorProject, directory?: string) {
  if (directory !== undefined) {
    if (!project.checkouts.some((checkout) => checkout.directory === directory && checkout.loaded))
      throw new Error("That project checkout is not loaded.")
    return directory
  }
  const loaded = project.checkouts.filter((checkout) => checkout.loaded)
  if (loaded.length === 1) return loaded[0]!.directory
  throw new Error(
    loaded.length > 1 ? "Select one loaded checkout." : "That project has no loaded checkout.",
  )
}

export function createDashboardContext(input: {
  client: () => OpenCodeClient
  signal: AbortSignal
  preferences?: DashboardPreferences
  observationDirectory?: () => string | undefined
  canClose?: () => boolean
  locationLoaded?(directory: string): Promise<boolean>
}): DashboardContext {
  const rpc = (client: OpenCodeClient) => client.rpc(Streams) as unknown as DashboardStreamsRpc
  const preferences = input.preferences ?? {
    split: 55,
    selected: "",
    detailOpen: false,
    detailSize: 0.4,
    flow: null,
  }
  const assertCurrent = (client: OpenCodeClient, directory: string | undefined) => {
    if (input.client() !== client || input.observationDirectory?.() !== directory)
      throw new Error("The server connection changed.")
    input.signal.throwIfAborted()
  }
  const scope = async (
    target: OperatorTarget = { kind: "all" },
    client = input.client(),
    signal = input.signal,
  ) => {
    const directory = input.observationDirectory?.()
    if (directory && input.locationLoaded && !(await input.locationLoaded(directory)))
      throw new Error("The Dashboard endpoint is not loaded.")
    signal.throwIfAborted()
    const current = await rpc(client).operatorScope(
      { target },
      { signal, ...(directory ? { location: { directory } } : {}) },
    )
    signal.throwIfAborted()
    assertCurrent(client, directory)
    return current
  }
  const transport = (
    target: OperatorTarget,
    client: OpenCodeClient,
    directory: string | undefined,
    signal = input.signal,
  ) =>
    dashboardStreams(
      client,
      target,
      signal,
      directory,
      input.canClose,
      directory && input.locationLoaded ? () => input.locationLoaded!(directory) : undefined,
    )
  const read = async <F, C extends Columns>(
    target: OperatorTarget,
    source: SourceRef<F, C>,
    options: GuiStreamOptions<F>,
  ) => {
    const client = input.client()
    const directory = input.observationDirectory?.()
    const rows = await readWindow(transport(target, client, directory), source, options)
    assertCurrent(client, directory)
    return rows
  }
  const stream = <F, C extends Columns>(
    target: OperatorTarget,
    source: SourceRef<F, C>,
    options: () => GuiStreamOptions<F>,
  ) =>
    createStream(
      createMemo(() => transport(target, input.client(), input.observationDirectory?.())),
      source,
      options,
    )
  const activityOptions = (task: string, plan: string, window = 40) => ({
    filter: { task, plan },
    order: "transition",
    window,
    anchor: "tail" as const,
  })
  const targetForRow = dashboardTargetForRow
  const owner = (selectedScope: OperatorScope, target: OperatorTarget & { kind: "project" }) => {
    const project = selectedScope.coverage.projects.find(
      (candidate) => candidate.key === target.key,
    )
    if (!project) throw new Error("That project is outside the registered Dashboard scope.")
    if (
      target.directory !== undefined &&
      !project.checkouts.some((candidate) => candidate.directory === target.directory)
    )
      throw new Error("That checkout is outside the registered Dashboard scope.")
    return project
  }

  return {
    scope: (target) => scope(target),
    sources: {
      transport: (target, signal) =>
        transport(
          target,
          input.client(),
          input.observationDirectory?.(),
          AbortSignal.any([input.signal, signal]),
        ),
      stream,
      read,
    },
    activity: {
      stream: (target, task, plan, window) =>
        stream(target, taskActivityRef, () => activityOptions(task, plan, window)),
      read: (target, task, plan, window) =>
        read(target, taskActivityRef, activityOptions(task, plan, window)),
    },
    preferences: {
      value: () => preferences,
      update: (patch) => Object.assign(preferences, patch),
    },
    navigation: {
      targetForRow,
      targetForLink: (scope, row) => targetForDirectory(scope, row.owner_directory),
      owner,
      withOwner: async (target, operation, callerSignal) => {
        const client = input.client()
        const endpoint = input.observationDirectory?.()
        const signal = callerSignal ? AbortSignal.any([input.signal, callerSignal]) : input.signal
        const current = await scope(target, client, signal)
        assertCurrent(client, endpoint)
        const directory = loadedCheckout(owner(current, target), target.directory)
        if (input.locationLoaded && !(await input.locationLoaded(directory)))
          throw new Error("That project checkout is not loaded.")
        signal.throwIfAborted()
        assertCurrent(client, endpoint)
        return operation(client, {
          signal,
          location: { directory },
        })
      },
    },
  }
}

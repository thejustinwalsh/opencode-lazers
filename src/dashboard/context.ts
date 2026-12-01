import { Contract } from "@opencode/plugin/gui"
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
    ): Promise<T>
    owner(scope: OperatorScope, target: OperatorTarget & { kind: "project" }): OperatorProject
  }
}

export const Dashboard = Contract.define<DashboardContext, "lazers.dashboard">("lazers.dashboard")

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

export function createDashboardContext(input: {
  client: () => OpenCodeClient
  signal: AbortSignal
  preferences: DashboardPreferences
  observationDirectory?: () => string | undefined
}): DashboardContext {
  const rpc = (client: OpenCodeClient) => client.rpc(Streams) as unknown as DashboardStreamsRpc
  const assertCurrent = (client: OpenCodeClient, directory: string | undefined) => {
    if (input.client() !== client || input.observationDirectory?.() !== directory)
      throw new Error("The server connection changed.")
    input.signal.throwIfAborted()
  }
  const scope = async (target: OperatorTarget = { kind: "all" }, client = input.client()) => {
    const directory = input.observationDirectory?.()
    const current = await rpc(client).operatorScope(
      { target },
      { signal: input.signal, ...(directory ? { location: { directory } } : {}) },
    )
    assertCurrent(client, directory)
    return current
  }
  const transport = (
    target: OperatorTarget,
    client: OpenCodeClient,
    directory: string | undefined,
  ) => {
    const server = rpc(client)
    return rpcStreamsTransport(
      () => ({
        ...server,
        open: (request, options) => server.openOperator({ ...request, target }, options),
      }),
      input.signal,
      directory ? { location: { directory } } : {},
    )
  }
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
      value: () => input.preferences,
      update: (patch) => Object.assign(input.preferences, patch),
    },
    navigation: {
      targetForRow,
      targetForLink: (scope, row) => targetForDirectory(scope, row.owner_directory),
      owner,
      withOwner: async (target, operation) => {
        const client = input.client()
        const endpoint = input.observationDirectory?.()
        const current = await scope(target, client)
        assertCurrent(client, endpoint)
        const project = owner(current, target)
        const loaded = project.checkouts.filter((checkout) => checkout.loaded)
        const directory =
          target.directory ?? (loaded.length === 1 ? loaded[0]?.directory : undefined)
        if (!directory)
          throw new Error(
            loaded.length > 1
              ? "Select one loaded checkout."
              : "That project has no loaded checkout.",
          )
        const selected = project.checkouts.find((checkout) => checkout.directory === directory)
        if (!selected?.loaded) throw new Error("That project checkout is not loaded.")
        return operation(client, {
          signal: input.signal,
          location: { directory },
        })
      },
    },
  }
}

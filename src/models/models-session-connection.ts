import { Streams } from "../streams/contract.ts"
import { readWindow, rpcStreamsTransport, type StreamsRpc } from "../streams/gui.ts"
import { taskScheduleRef } from "../streams/sources/tasks-ref.ts"
import { MODEL_ASSIGNMENTS_WINDOW, modelAssignmentsRef } from "../streams/sources/models-ref.ts"
import { trajectoryEffortRef } from "../trajectory-panel/streams.ts"
import { summaryOf } from "../tasks/summary-row.ts"
import { readTaskDetail } from "../tasks/detail-read.ts"
import { Models } from "./contract.ts"
import { assignmentSettingsOf, type AssignmentLayerRow } from "./assignment-settings.ts"
import { READ_DEADLINE_MS, withReadDeadline } from "./read-deadline.ts"
import type { ModelsPreference } from "./panel-shared.ts"
import type { ModelsConnection, ModelsSource } from "./models-binding.ts"
import type { StreamsTransport } from "../streams/gui.ts"
import type { OperatorTarget } from "../projects/operator-contract.ts"

/** Session authorization, host location and native task reads stay in the native adapter. */
export function createModelsSessionConnection(
  source: ModelsSource,
  prefs: () => ModelsPreference,
  signal: AbortSignal,
  connected: () => boolean,
): ModelsConnection {
  const { client, project, session } = source
  if (!session) throw new Error("Native Models requires its owning session")
  const location = { location: { directory: project } }
  const streamsFor = (signal: AbortSignal) =>
    rpcStreamsTransport(() => client.rpc(Streams) as unknown as StreamsRpc, signal, location)
  return createModelsConnection({
    source,
    prefs,
    signal,
    connected,
    streamsFor,
    caller: { sessionID: session },
  })
}

export function createModelsConnection(input: {
  source: ModelsSource
  prefs(): ModelsPreference
  signal: AbortSignal
  connected(): boolean
  streamsFor(signal: AbortSignal): StreamsTransport
  comparisonStreams?: StreamsTransport
  caller:
    | { sessionID: string }
    | { operator: Extract<OperatorTarget, { kind: "project" }> & { directory: string } }
}) {
  const { source, prefs, signal, connected, streamsFor, caller } = input
  const { client, project, projectID, session } = source
  const models = client.rpc(Models)
  const location = { location: { directory: project } }
  const streams = streamsFor(signal)
  const scope = { projectDirectory: project, ...(session ? { sessionID: session } : {}) }
  const taskScope = session ? { kind: "project" as const, sessionID: session } : undefined
  return {
    streams,
    comparisonStreams: input.comparisonStreams,
    scope,
    configurePriceSources: (expectedRevision, sources, signal) =>
      models.configurePriceSources(
        { ...caller, expectedRevision, sources },
        { ...location, signal },
      ),
    transport: {
      refreshSources: (parent, force) =>
        withReadDeadline(
          parent,
          (signal) =>
            models.refreshSources(
              { ...caller, ...(force ? { force: true } : {}) },
              { ...location, signal },
            ),
          2 * READ_DEADLINE_MS,
        ),
      settings: (taskID, parent, requestedAgent) =>
        withReadDeadline(parent, async (signal) => {
          const agentID = requestedAgent ?? prefs().assignmentAgentID ?? undefined
          const rows = await readWindow(streamsFor(signal), modelAssignmentsRef, {
            filter: { ...scope, taskID: taskID ?? null, ...(agentID ? { agentID } : {}) },
            order: "subject",
            window: MODEL_ASSIGNMENTS_WINDOW,
          })
          return assignmentSettingsOf(
            rows as unknown as AssignmentLayerRow[],
            project,
            taskID ?? null,
            agentID,
          )
        }),
      configure: (update, signal) =>
        models.configure({ ...caller, ...update }, { ...location, signal }),
      queryTasks: (parent) =>
        withReadDeadline(parent, async (signal) => {
          const rows = await readWindow(streamsFor(signal), taskScheduleRef, {
            filter: { project, scope: taskScope, state: "all", includeRetired: true },
            order: "recent",
            window: 100,
          })
          return { projectDirectory: project, tasks: rows.map((row) => summaryOf(row)) }
        }),
      getTask: (taskID, signal) =>
        readTaskDetail(
          (source, options) => readWindow(streamsFor(signal), source, options),
          { project, scope: taskScope, taskID },
          { payloads: "all" },
        ),
      trajectoryStatus: async (taskID, signal) => {
        if (!taskScope)
          return {
            projectID,
            scope: { kind: "project" },
            report: { task: { id: taskID } },
          }
        const [row] = await readWindow(streamsFor(signal), trajectoryEffortRef, {
          filter: { projectDirectory: project, scope: taskScope, taskID },
          order: "effort",
          window: 1,
        })
        return {
          projectID,
          scope: { kind: "project" },
          report: { task: { id: taskID }, effort: row?.effort },
        }
      },
      online: connected,
    },
  } satisfies ModelsConnection
}

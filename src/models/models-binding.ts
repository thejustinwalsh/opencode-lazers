import type { OpenCodeClient } from "@opencode/client/promise"
import type { StreamsTransport } from "../streams/gui.ts"
import type { TaskTrajectoryRequest } from "../tasks/panel.tsx"
import type { ModelComparisonTransport } from "./comparison-state.ts"
import type { ModelsPreference } from "./panel-shared.ts"
import type { ModelPriceSource, ModelPriceSourceWriteOutput } from "./price-source-settings.ts"
import type { OperatorTarget } from "../projects/operator-contract.ts"

/** Identity and transport belong to the mounting surface, never to a fabricated session. */
export type ModelsSource = {
  client: OpenCodeClient
  server: string
  projectID: string
  project: string
  directory: string
  session?: string
  comparisonTarget?: OperatorTarget
}

export function modelsSourceKey(source: ModelsSource | undefined) {
  return source
    ? JSON.stringify([
        source.server,
        source.projectID,
        source.project,
        source.session,
        source.directory,
        source.comparisonTarget ?? null,
      ])
    : ""
}

export type ModelsConnection = {
  streams: StreamsTransport
  comparisonStreams?: StreamsTransport
  scope: { projectDirectory: string; sessionID?: string }
  transport: ModelComparisonTransport
  configurePriceSources(
    expectedRevision: number,
    sources: ModelPriceSource[],
    signal: AbortSignal,
  ): Promise<ModelPriceSourceWriteOutput>
}

export type ModelsBinding = {
  current(): ModelsSource | undefined
  ready(): boolean
  connected(): boolean
  prefs(): ModelsPreference
  save(change: Partial<ModelsPreference>): void
  open(source: ModelsSource, signal: AbortSignal): ModelsConnection
  openTrajectory(target: TaskTrajectoryRequest): void
}

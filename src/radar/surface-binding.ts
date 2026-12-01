import type { Accessor } from "solid-js"
import type { RadarScope } from "../streams/sources/radar-ref.ts"
import type { StreamsTransport } from "../streams/gui.ts"
import type { RadarViewChoice } from "./radar-header.tsx"
import type { RadarView } from "./view-preferences.ts"

export type RadarSurfaceView = RadarViewChoice | "lifecycle"

export type RadarConnection = {
  /** Keep the object stable until the endpoint, server client or authorized scope changes. */
  key: string
  projectDirectory: string
  /** Do not represent one checkout's scheduler or workload row as an all-project total. */
  allProjects?: boolean
  /** Only the native session panel supplies this. Operator transport authorizes its own scope. */
  scope?: RadarScope & { kind: "session" | "project" }
  transport(signal: AbortSignal): StreamsTransport
}

export type RadarSurfaceBinding = {
  visible: Accessor<boolean>
  ready: Accessor<boolean>
  online: Accessor<boolean>
  error: Accessor<unknown>
  connection: Accessor<RadarConnection | undefined>
  preferences: {
    value: Accessor<RadarView>
    update(change: Partial<RadarView>): void
    view: Accessor<RadarSurfaceView>
    changeView(view: RadarSurfaceView): void
  }
  navigation: {
    openTasks?(): void
    openWorker?(sessionID: string, projectDirectory?: string): void
    openTask?(taskID: string, projectDirectory?: string): void
    openTrajectory?(taskID: string, reference?: string, projectDirectory?: string): void
    openReview?(
      target: {
        taskID: string
        attemptID: string
        status: string
        artifact?: string
        path?: string
      },
      projectDirectory?: string,
    ): void
  }
}

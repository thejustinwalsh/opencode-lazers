/**
 * Pure answers for the Radar panel: a compact description of the world at one moment, expanded
 * into the stream frames (`radar-streams.ts`) the real panel reads. No browser dependencies, so the build script can validate it.
 * Times are story milliseconds: 0 is the story's start and the demo's `Date.now()` is `T0 + clock`.
 */
export interface DemoCall {
  /** Native tool name: read, edit, bash, grep... */
  tool: string
  /** One redacted line of what the call ran: its command, file or pattern. */
  detail?: string
  /** File the call read or edited. */
  path?: string
  op?: "read" | "edit" | "patch"
  /** Story ms the call started. */
  at: number
  /** How long it ran; absent while it is still running. */
  ms?: number
  /** Error text of a failed call. */
  failed?: string
}
export interface DemoModel {
  providerID: string
  id: string
  variant?: string
}
export interface DemoWorker {
  /** Reference number: 204 is LZ-204. */
  n: number
  title: string
  state: "preparing" | "running" | "verifying"
  /** Story ms the attempt started; negative when it began before the story. */
  startedAt: number
  model: DemoModel
  /** The calls the live read lists, oldest first. */
  calls: DemoCall[]
  /** Tool calls the attempt has made in all; at least `calls.length`. */
  toolCount: number
  files?: number
  /** Why the task is held: the worker is waiting rather than running. */
  held?: string
  /** An open worker concern with the rule's recommended action. */
  concern?: {
    line: string
    action?: "acknowledge" | "steer" | "takeover" | "cancel"
    because?: string
  }
}
export interface DemoTaskRef {
  n: number
  title: string
}
export interface RadarData {
  /** Observation revision: every step that changes what a service would answer raises it. */
  rev: number
  architect: { busy: boolean; model: DemoModel; calls: DemoCall[]; updatedAt: number }
  workers: DemoWorker[]
  /** Recorded task counts behind the project summary and the Map's Queue group. */
  needsYou: DemoTaskRef[]
  failed: DemoTaskRef[]
  queued: DemoTaskRef[]
}

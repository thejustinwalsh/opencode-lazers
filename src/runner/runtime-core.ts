import type { ProgressRecorder } from "../progress/recorder.ts"
import type { RunnerHost } from "./host.ts"
import type { RunnerStore } from "./store.ts"
import type { PlanWorkspaceObservation } from "./plan-workspace/binding.ts"
import type { AttemptRow } from "./store.ts"
import type { VerificationReview } from "./verification-review.ts"

/**
 * What every module split out of `TaskRuntime` reads from the coordinator. `host` is the
 * takeover-aware host, never the one the constructor received.
 */
export type RuntimeCore = {
  readonly store: RunnerStore
  readonly host: RunnerHost
  readonly projectID: string
  readonly owner: string
  readonly directory: string
  readonly dataDirectory: string
  readonly now: () => number
  readonly progress: ProgressRecorder
  readonly completionFailureLimit?: (agentID: string) => number
  readonly skillGuidance?: (
    attempt: AttemptRow,
    scope: import("./scope.ts").ScopeModel,
  ) => Promise<string>
  readonly gambitRepairGuidance?: (
    attempt: AttemptRow,
    correction: string,
    evidence: NonNullable<Parameters<VerificationReview["repairFailureBrief"]>[1]>,
    signal?: AbortSignal,
  ) => Promise<(() => string) | undefined>
  readonly planWorkspaceDirectory: (body: string) => string
  readonly observePlanWorkspace: (
    body: string,
    planID?: string,
  ) => Promise<PlanWorkspaceObservation>
}

/** Asks the coordinator for another pass over the plans; modules never touch `tickRequested`. */
export type RetickRequest = () => void

import type { DelegatedAgentCapacity } from "../delegated-agent-capacity.ts"
import type { RunnerHost, HostSession } from "../host.ts"
import type { RunnerStore } from "../store.ts"

export type IntegrationReviewContext = {
  store: RunnerStore
  host: RunnerHost
  capacity: DelegatedAgentCapacity
  projectID: string
  directory: string
  now: () => number
  validArchitect: (session: HostSession | null | undefined) => session is HostSession
}

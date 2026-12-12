import type { WorkerAgent } from "./worker-agent.ts"
import type { ModelPolicy } from "./schema.ts"
import type { OutcomeOwnership, OutcomeInboxEntry } from "./inbox.ts"
import type { PrivacyStats } from "../trajectory/privacy.ts"
import type { HostMessageClient } from "../core/host-messages.ts"
import type { NativeWorkerAgentDefinition } from "./agents/native.ts"

export type RunnerHostMessage = {
  compaction?: "running" | "completed" | "failed"
  id: string
  text: string
  type?: string
  metadata?: Record<string, unknown>
}

export type ArchitectSourceResult = {
  state: "running" | "completed" | "failed"
  finish: "stop" | "length" | "tool-calls" | "content-filter" | "error" | "unknown" | null
  toolCounts: { running: number; completed: number; failed: number; other: number }
}

/** Bounded provider failure from the latest native idle marker; response bodies are excluded. */
export type NativeProviderFailure = {
  type: string
  message: string
  status?: number
  retryAfterMs?: number
}

export type ArchitectSourceObservation = { updatedAt: number; inbox: string }
export type ArchitectInputPage = {
  inbox: Array<Pick<OutcomeInboxEntry, "id" | "type" | "delivery" | "metadata">>
  messages: Array<{
    id: string
    type: string
    metadata?: Record<string, unknown>
    result?: ArchitectSourceResult
  }>
  nextCursor: string | null
  observation?: ArchitectSourceObservation
  unchanged?: boolean
  archived?: boolean
}

export type ArchitectSourceMessage = {
  id: string
  type: "user" | "synthetic" | "assistant"
  text: string
  privacy: PrivacyStats
}

export type HostSession = {
  id: string
  parentID?: string
  projectID: string
  directory: string
  agent?: string
  metadata?: Record<string, unknown>
  archived: boolean
  /** Birth time of this native session, including a recreation at a previously reserved ID. */
  createdAt?: number
  /** Native `time.updated` of the session, when the host reports it. Moves with any change to it. */
  updatedAt?: number
  /** Current native foreground execution; absence is not a background-quiescence claim. */
  busy: boolean
  /**
   * `session.active()` listed this session but every other signal contradicts it
   * (completed newest turn, empty inbox, no approvals, shells or children). `busy`
   * is already false; the cause is for a one-time diagnostic.
   */
  staleActive?: { cause: string }
  /** A native inbox entry still awaits this worker. */
  pendingInput?: boolean
  /** Native permission/form requests remain open at this worker's assigned location. */
  pendingPermissions?: number
  pendingForms?: number
  /** Native execution observations changed during a detail read; retry before acting. */
  observationUnstable?: boolean
  /** Detail-read lineage for the most recent admitted native input. */
  turn?: {
    restartInputs?: readonly string[]
    inputID: string | null
    state: "pending" | "completed" | "interrupted" | "unknown"
  }
  /**
   * Live background activity, read from the host at observation time. Running
   * shells have a cwd inside this worker's worktree; active children are
   * descendant sessions. Absent means none were observed.
   */
  runningShells?: number
  activeChildren?: number
  /** Native jobs still running or awaiting result consumption, independent of location loading. */
  pendingJobs?: number
  /**
   * Last time a running shell's output grew: the newest modification time of the output files
   * of this worker's running shells (their start when the file cannot be read). A shell that
   * keeps printing is alive; a silent one is not progress. Absent when no shell runs.
   */
  shellOutputAt?: number
  idleAt?: number
  /** Last model activity: assistant completion or request start. Preferred over `idleAt` for cache warmth. */
  activityAt?: number
  /** Deadline estimated from a routed provider request. */
  dispatchCache?: { expiresAt: number; ttlMs: number }
  outcome?: "succeeded" | "failed" | "interrupted"
  /** Latest native provider admission/connection failure, cleared by a later successful turn. */
  providerFailure?: NativeProviderFailure
  model?: ModelPolicy
  usage?: {
    input: number
    output: number
    reasoning: number
    cacheRead: number
    cacheWrite: number
    provenance: string
  }
  /**
   * Prompt size of the newest model request (input plus cache). Unlike `usage` and `tokens`,
   * which are cumulative spend, this is how full the session's context window is now.
   */
  contextTokens?: number
  tokens: number | null
  tools: number
  cost: number | null
  /**
   * The current turn when requested with `{ messages: true }`: the newest native input and every
   * message after it, oldest first. Earlier history is not read; use `RunnerHost.message` for
   * one older message.
   */
  messages: RunnerHostMessage[]
  /** Assistant messages in `messages` (detailed reads only). */
  turnAssistants?: number
}
export type WorkerInstruction = {
  sessionID: string
  attemptID: string
  projectID: string
  directory: string
  key: string
  text: string
}
export type WorktreeLocationRetirement =
  "evicted" | "not-loaded" | "active-session" | "current-location" | "unavailable"
export type WorktreeActivityObservation =
  { state: "settled" } | { state: "unsettled"; reason: string }
export type WorkerPlacementObservation = { moveID?: string; problem?: string }

/** Host uncertainty is an error unless the operation explicitly reports a pending observation. */
export interface RunnerHost {
  requestCompaction?(
    sessionID: string,
    controlID: string,
    stillEligible: () => boolean,
  ): Promise<void>
  /** Native message reads used for per-session context-boundary reconciliation. */
  messages?: HostMessageClient
  /** Current native agent selection; IDs and model/effort are preserved exactly. */
  workerModel?(agent?: WorkerAgent): Promise<ModelPolicy | undefined>
  /** Canonical native registry definition; missing, disabled and primary-only IDs are refused. */
  workerAgentDefinition?(agent: WorkerAgent): Promise<NativeWorkerAgentDefinition>
  /** Native adapters preserve only pinned typed creation failures; all other throws remain uncertain. */
  worktree(input: { directory: string; base: string }): Promise<string>
  worktrees(): Promise<string[]>
  removeWorktree(directory: string): Promise<void>
  /** Read native sessions, inputs, approvals, forms, shells and jobs for one exact checkout. */
  observeWorktreeActivity?(directory: string): Promise<WorktreeActivityObservation>
  /** Evict only a positively cleaned checkout with no active sessions; absence is a no-op. */
  retireWorktreeLocation?(directory: string): Promise<WorktreeLocationRetirement>
  /**
   * Session metadata is the normal heartbeat path. Request messages only for
   * explicit reconciliation or final accounting, where message history is
   * needed to prove a receipt or count completed tools.
   */
  session(id: string, options?: { messages?: boolean }): Promise<HostSession | null>
  /** Explicit stopped-owner route change; never prompts or moves the session. */
  switchModel?(input: OwnedModelSwitch & { confirm(): Promise<void> }): Promise<void>
  /**
   * One message of a session by ID: a point read that does not depend on how much history the
   * session holds. Absent means the host has no such message. Older injected hosts without it
   * can still be asked through the current turn that `session(..., { messages: true })` returns.
   */
  /** Native input containing this exact assistant tool call. */
  completionInput?(
    sessionID: string,
    assistantID: string,
  ): Promise<{ inputID: string; restartInputs: string[] } | undefined>
  message?(sessionID: string, messageID: string): Promise<RunnerHostMessage | undefined>
  /**
   * Text of the newest assistant message that precedes the current turn: one assistant-only
   * descending page, skipping the `skip` assistant messages the current turn already holds.
   */
  earlierAssistantText?(sessionID: string, skip: number): Promise<string | undefined>
  /** Public native inbox snapshot; the adapter verifies it belongs to this process. */
  outcomeInbox?(sessionID: string): Promise<OutcomeInboxEntry[]>
  /** Rearm one already-queued, owned native outcome with its original input ID. */
  resumeOutcome?(ownership: OutcomeOwnership, stillAllowed: () => boolean): Promise<boolean>
  /** One ordered page of original Architect inputs plus the current native inbox. */
  architectInputPage?(
    sessionID: string,
    cursor?: string,
    known?: ArchitectSourceObservation,
  ): Promise<ArchitectInputPage>
  /** Read one selected original message from an authenticated same-project Architect session. */
  architectSourceMessage?(sessionID: string, messageID: string): Promise<ArchitectSourceMessage>
  /** Revalidates ownership and queued state immediately before native cancellation. */
  cancelOutcome?(input: {
    sessionID: string
    inboxID: string
    ownership: OutcomeOwnership
  }): Promise<void>
  create(input: {
    id: string
    parentID?: string
    agent: string
    model: ModelPolicy
    directory: string
    title: string
    attemptID: string
  }): Promise<void>
  createIntegrationReview?(input: {
    id: string
    model: ModelPolicy
    directory: string
    title: string
    reviewID: string
  }): Promise<void>
  createArchitect(input: {
    id: string
    parentID?: string
    directory: string
    model?: ModelPolicy
    title: string
    planID: string
    planIDs?: string[]
    /** Task stream affinity for a fresh named context; absent for plan-level planning. */
    streamTaskIDs?: string[]
    streamDependentTaskIDs?: string[]
    sourceSessionID: string
  }): Promise<void>
  /** Exact native session archive control; renewal requires this and input observation. */
  updateSession?(input: { sessionID: string; archived: boolean }): Promise<void>
  /** Waits for foreground completion only; callers must still inspect active/inbox controls. */
  waitForSession?(sessionID: string): Promise<void>
  /** Retire an already integrated worker after observing its current native inventory. */
  retireIntegratedWorker?(input: {
    stillRetired?(): boolean
    projectID: string
    attemptID: string
    agentID: WorkerAgent
    sessionID: string
    workspace: string
  }): Promise<void>
  /** Place the exact worker and check its definition before prompt intent. Pending keeps the reservation. */
  prepareWorkerAgent?(input: {
    sessionID: string
    directory: string
    attemptID: string
    model: ModelPolicy
    moveIfNeeded: boolean
    placement: {
      previous?: WorkerPlacementObservation
      /** Exclusively persist the intent before sending; false never authorizes a move. */
      claim(): boolean
      /** Persist readback only while this preparation still owns the reservation. */
      record(observation: WorkerPlacementObservation): boolean
    }
  }): Promise<"pending" | void>
  prompt(input: {
    sessionID: string
    id: string
    text: string
    directory: string
    attemptID?: string
    model?: ModelPolicy
    moveIfNeeded?: boolean
  }): Promise<void>
  promptIntegrationReview?(input: {
    sessionID: string
    id: string
    reviewID: string
    directory: string
    model: ModelPolicy
    text: string
  }): Promise<void>
  /** Durable keyed upsert/readback only; never prompts, moves or restarts a worker. */
  updateInstruction(input: WorkerInstruction): Promise<void>
  notify(
    input: {
      sessionID: string
      id: string
      text: string
      resume: boolean
      metadata?: OutcomeOwnership
    },
    /** Final synchronous ownership check after target lookup, before native queue submission. */
    beforeSubmit?: () => void,
  ): Promise<void>
  interrupt(id: string): Promise<void>
  /** Stop running shell jobs owned by the exact worker attempt during cancellation. */
  cancelWorkerShellJobs?(input: {
    sessionID: string
    attemptID: string
    directory: string
    confirm(): boolean
  }): Promise<void>
  /**
   * Cancel the inbox entries of the attempt's own idle worker session: input the host queued for
   * a session that is not running and will not run it (a shell notice queued across a restart).
   * Refuses unless the session is the attempt's worker, not active, with no running shell.
   * Returns the cancelled entry IDs.
   */
  cancelStrandedInput?(input: {
    sessionID: string
    attemptID: string
    directory: string
  }): Promise<string[]>
  /**
   * Steer one message into a running worker's current turn (consumed at its next step). Only the
   * attempt's own worker session; never resumes an idle worker. `confirm` runs after the session
   * is read and immediately before the send, so a replaced attempt refuses the message.
   */
  steerWorker?(input: SteerWorkerInput): Promise<void>
  /**
   * Where a steered message stands in the worker's transcript: absent, or in it with the first
   * completed assistant step after it. Read-only.
   */
  steeredMessage?(sessionID: string, messageID: string): Promise<SteeredMessage | undefined>
}

export type OwnedModelSwitch = {
  sessionID: string
  projectID: string
  directory: string
  owner: { kind: "attempt"; id: string; agentID: string } | { kind: "review"; id: string }
  inputID: string
  from: ModelPolicy
  to: ModelPolicy
}

export type SteerWorkerInput = {
  sessionID: string
  attemptID: string
  directory: string
  /** The recorded agent of the attempt; another agent in the session refuses the message. */
  agent?: string
  id: string
  text: string
  description: string
  metadata: Record<string, string>
  confirm?: () => void
}
/** `seen` is the first completed step after the message and when that step began. */
export type SteeredMessage = { seen?: { messageID: string; at: number } }

/** Foreground idleness does not settle delegated work or its undelivered result. */
export function workerHasBackgroundWork(
  session: Pick<HostSession, "runningShells" | "activeChildren" | "pendingJobs">,
): boolean {
  return (
    (session.runningShells ?? 0) > 0 ||
    (session.activeChildren ?? 0) > 0 ||
    (session.pendingJobs ?? 0) > 0
  )
}

/** Native activity which still belongs to a session even after it submits a result. */
export function nativeSessionHasActivity(session: HostSession) {
  return Boolean(
    session.busy ||
    session.pendingInput ||
    session.pendingPermissions ||
    session.pendingForms ||
    session.observationUnstable ||
    workerHasBackgroundWork(session),
  )
}

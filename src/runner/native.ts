import { sameNativeModel } from "./model-route.ts"
import { sessionActivity } from "./native-session-activity.ts"
import { deliverScopeEntry } from "./scope-narrowing/native-entry.ts"
import { switchOwnedNativeModel } from "./owned-model-switch.ts"
import { attemptWorkerAgent, isWorkerAgent, matchesAttemptWorkerAgent } from "./worker-agent.ts"
import { ModelMappingStore } from "../models/mapping-store.ts"
import { requireCanonicalWorkerAgent } from "./agents/native.ts"
import { prepareNativeWorkerDefinition } from "./agents/worktree-setup.ts"
import type { WorkerAgentWorktreeSetup } from "./agents/worktree-setup.ts"
import type { Plugin } from "@opencode/plugin/effect"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { AbsolutePath } from "@opencode/schema/schema"
import { Cause, DateTime, Effect, Exit } from "effect"
import type {
  ArchitectInputPage,
  ArchitectSourceResult,
  NativeProviderFailure,
  RunnerHostMessage,
  RunnerHost,
  WorkerPlacementObservation,
  WorktreeLocationRetirement,
} from "./host.ts"
import type { ModelPolicy } from "./schema.ts"
import type { TaskRepository } from "../storage.ts"
import {
  firstCompletedStepAfter,
  HOST_MESSAGE_PAGE_SIZE,
  installHostMessageSchema,
  latestMessages,
  latestTurn,
  sessionToolCount,
  type HostMessageClient,
} from "../core/host-messages.ts"
import { hostPage } from "../core/host-page.ts"
import { ensureArchitectMap } from "../context/architect-map.ts"
import { ensureArchitectProfileGuidance } from "../projects/profile-guidance.ts"
import { stat } from "node:fs/promises"
import { basename, dirname, resolve } from "node:path"
import type { OutcomeInboxEntry } from "./inbox.ts"
import { isOwnedQueuedOutcome } from "./inbox.ts"
import { isNativeInput, retainedNativeInputID } from "./native-input.ts"
import { NativeWorktreeCreationFailure, nativeWorktreeFailureEvidence } from "./startup-recovery.ts"
import { privacyStats, safeText } from "../trajectory/privacy.ts"
import { sameProject } from "../project-key.ts"
import {
  nativeProjectMatches,
  nativeWorkerHasUnsettledActivity,
  nativeWorkerIdentityMatches,
  projectCanonicalDirectory,
} from "./cleanup/native-project.ts"
import {
  daemonShellsInWorkspace,
  observeNativeWorktreeActivity,
} from "./cleanup/native-worktree-activity.ts"
import { sameCanonicalProjectDirectory } from "./cleanup/canonical-ownership.ts"
import { nativeShellWorkingDirectories } from "./cleanup/native-shell-directories.ts"
import { stockShellWorkingDirectories } from "./cleanup/stock-shell-directories.ts"
import {
  observeNativeProjectRevision,
  prepareNativeNoStartCachePlan,
  seedNativeTaskWorktreeCache,
  type NativeNoStartCachePlan,
} from "./native-worktree-cache.ts"

export type NativeInboxEndpoint = NonNullable<Awaited<ReturnType<typeof Service.discover>>>
export type NativeInboxClient = {
  location?: Pick<ReturnType<typeof OpenCode.make>["location"], "get">
  rpc: ReturnType<typeof OpenCode.make>["rpc"]
  server: Pick<ReturnType<typeof OpenCode.make>["server"], "info">
  form: Pick<ReturnType<typeof OpenCode.make>["form"], "list">
  permission: Pick<ReturnType<typeof OpenCode.make>["permission"], "request">
  session: Pick<
    ReturnType<typeof OpenCode.make>["session"],
    "active" | "get" | "synthetic" | "inbox" | "update" | "list" | "message"
  > & {
    message: Pick<ReturnType<typeof OpenCode.make>["session"]["message"], "get">
  }
  experimental: {
    session: Pick<ReturnType<typeof OpenCode.make>["experimental"]["session"], "log">
    job: Pick<ReturnType<typeof OpenCode.make>["experimental"]["job"], "list" | "cancel">
  }
  message: Pick<ReturnType<typeof OpenCode.make>["message"], "list">
  shell: Pick<ReturnType<typeof OpenCode.make>["shell"], "list">
  shellWorkingDirectories?(): Promise<string[]>
  debug: Pick<ReturnType<typeof OpenCode.make>["debug"], "location">
  project?: Pick<ReturnType<typeof OpenCode.make>["project"], "list">
  worktree?: Pick<ReturnType<typeof OpenCode.make>["worktree"], "list">
}
export type NativeInboxDependencies = {
  discover: typeof Service.discover
  make(endpoint: NativeInboxEndpoint): NativeInboxClient
  processID(): number
}

const nativeInboxDependencies: NativeInboxDependencies = {
  discover: (options) => Service.discover(options),
  make: (endpoint) => {
    const service = { baseUrl: endpoint.url, headers: Service.headers(endpoint) }
    return Object.assign(OpenCode.make(service), {
      shellWorkingDirectories: nativeShellWorkingDirectories(
        service,
        fetch,
        stockShellWorkingDirectories,
      ),
    })
  },
  processID: () => process.pid,
}

class NativeProcessMismatchError extends Error {}

async function createNativeRunnerSession(
  ctx: Plugin.Context,
  input: {
    id: string
    parentID?: string
    agent: string
    model: ModelPolicy
    directory: string
    title: string
    metadata: Record<string, string>
  },
) {
  const model = {
    id: Model.ID.make(input.model.id),
    providerID: Provider.ID.make(input.model.providerID),
    ...(input.model.variant !== undefined
      ? { variant: Model.VariantID.make(input.model.variant) }
      : {}),
  }
  await Effect.runPromise(
    ctx.session.create({
      id: Session.ID.make(input.id),
      ...(input.parentID ? { parentID: Session.ID.make(input.parentID) } : {}),
      agent: Agent.ID.make(input.agent),
      model,
      location: { directory: AbsolutePath.make(input.directory) },
      title: input.title,
      metadata: input.metadata,
    }),
  )
}

/**
 * A child session is created at its parent's location, whatever location the create request
 * names. Before a prompt, the exact session is checked, moved with the native API, waited for,
 * then read back and checked again in the requested directory.
 */
async function placeNativeSession(
  ctx: Plugin.Context,
  input: {
    sessionID: string
    directory: string
    matches: (session: NativeSessionInfo) => boolean
    identityError: string
    locationError: string
    /** Message for a session that must already be in place; omitted when moving is allowed. */
    unmovableError?: string
  },
) {
  const sessionID = Session.ID.make(input.sessionID)
  const before = await Effect.runPromise(ctx.session.get({ sessionID }))
  if (!input.matches(before)) throw new Error(input.identityError)
  if (before.location.directory !== input.directory) {
    if (input.unmovableError) throw new Error(input.unmovableError)
    await Effect.runPromise(
      ctx.session.move({ sessionID, directory: AbsolutePath.make(input.directory) }),
    )
    await Effect.runPromise(ctx.session.wait({ sessionID }))
  }
  const located = await Effect.runPromise(ctx.session.get({ sessionID }))
  if (located.location.directory !== input.directory || !input.matches(located))
    throw new Error(input.locationError)
  return sessionID
}

async function workerPlacementInventory(client: NativeInboxClient, sessionID: string) {
  const inbox = await client.session.inbox.list({ sessionID })
  const active = await client.session.active()
  if (!Array.isArray(inbox) || !active || typeof active !== "object" || Array.isArray(active))
    throw new Error("Native worker placement inventory is unavailable")
  return { inbox, active }
}

function queuedWorkerMove(
  inbox: Awaited<ReturnType<typeof workerPlacementInventory>>["inbox"],
  session: NativeSessionInfo,
  directory: string,
) {
  const [move, conflicting] = inbox.filter((entry) => entry.type === "move")
  if (
    !conflicting &&
    move?.sessionID === session.id &&
    move.payload.projectID === session.projectID &&
    move.payload.location.directory === directory
  )
    return move.id
}

/** Observe or admit one native placement without waiting for the foreground runner to stop. */
async function prepareWorkerPlacement(
  ctx: Plugin.Context,
  inventory: () => ReturnType<typeof workerPlacementInventory>,
  input: Parameters<NonNullable<RunnerHost["prepareWorkerAgent"]>>[0],
  matches: (session: NativeSessionInfo) => boolean,
): Promise<"ready" | "pending"> {
  const sessionID = Session.ID.make(input.sessionID)
  const { placement } = input
  let previous = placement.previous
  const record = (observation: WorkerPlacementObservation) => {
    if (!placement.record(observation)) return false
    previous = observation
    return true
  }
  const unresolved = (problem: string) => {
    record({ ...(previous?.moveID ? { moveID: previous.moveID } : {}), problem })
    return "pending" as const
  }
  const rememberQueuedMove = (moveID: string | undefined) => {
    if (!moveID || (previous?.moveID && previous.moveID !== moveID)) return
    if (previous?.moveID === moveID && previous.problem === undefined) return
    record({ moveID })
  }
  const read = async () => {
    const { inbox, active } = await inventory()
    const current = await Effect.runPromise(ctx.session.get({ sessionID }))
    if (!matches(current))
      throw new Error("Worker definition check target is not the exact assigned session and route")
    rememberQueuedMove(queuedWorkerMove(inbox, current, input.directory))
    if (inbox.length || Object.hasOwn(active, sessionID)) return "pending"
    return current.location.directory === input.directory ? "ready" : "unplaced"
  }
  try {
    const before = await read()
    if (before !== "unplaced") return before
    if (previous)
      return unresolved(
        "Native placement is not confirmed and the worker is outside its assigned worktree",
      )
    // The pinned move endpoint does not accept an input ID or return one. Record the intent
    // first, then retain the host-created ID if queued. Missing evidence never authorizes replay.
    if (!placement.claim()) return "pending"
    previous = {}
    await Effect.runPromise(
      ctx.session.move({ sessionID, directory: AbsolutePath.make(input.directory) }),
    )
    return (await read()) === "ready" ? "ready" : "pending"
  } catch (error) {
    if (!previous || isNativePlacementRefusal(error)) throw error
    return unresolved(
      safeText(`Native placement read or admission failed: ${String(error)}`, privacyStats()),
    )
  }
}

/** These pinned move errors are raised before an inbox entry is admitted. */
function isNativePlacementRefusal(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    [
      "Session.DestinationNotFoundError",
      "Session.DestinationNotDirectoryError",
      "Session.DestinationUnavailableError",
    ].includes(String(error._tag))
  )
}

type AttemptPromptInput = {
  sessionID: string
  attemptID?: string
  model?: ModelPolicy
}

type AttemptInstructionInput = {
  sessionID: string
  attemptID: string
  projectID: string
  directory: string
}

function matchesAttemptSession(
  session: Session.Info,
  input: Pick<AttemptInstructionInput, "sessionID" | "attemptID">,
  projectID: string,
  policy: string | undefined,
): boolean {
  return Boolean(
    policy &&
    session.id === input.sessionID &&
    session.projectID === projectID &&
    matchesAttemptWorkerAgent(session.agent, policy) &&
    session.metadata?.lazersAttemptID === input.attemptID &&
    session.time.archived === undefined,
  )
}

function promptMatchesAttempt(
  session: Session.Info,
  input: AttemptPromptInput,
  projectID: string,
  policy: string | undefined,
): boolean {
  if (input.attemptID === undefined) return true
  return (
    matchesAttemptSession(
      session,
      { sessionID: input.sessionID, attemptID: input.attemptID },
      projectID,
      policy,
    ) &&
    (!input.model || sameNativeModel(session.model, input.model))
  )
}

function instructionMatchesAttempt(
  session: Session.Info,
  input: AttemptInstructionInput,
  projectID: string,
  policy: string | undefined,
): boolean {
  return (
    matchesAttemptSession(session, input, projectID, policy) &&
    input.projectID === projectID &&
    session.projectID === input.projectID &&
    session.location.directory === input.directory
  )
}

async function assertNativeProcess(
  ctx: Plugin.Context,
  client: NativeInboxClient,
  dependencies: NativeInboxDependencies,
) {
  const info = await client.server.info()
  if (info.pid !== dependencies.processID() || info.version !== ctx.app.version)
    throw new NativeProcessMismatchError(
      "Native outcome inbox service is not this OpenCode host process",
    )
}

type NativeWorkerObservation = {
  active: boolean
  pendingInput: boolean
  inbox: string
  pendingPermissions: number
  locationPendingPermissions: number
  permissionRequests: string
  pendingForms: number
  locationPendingForms: number
  forms: string
  shells: string
  runningShells: number
  pendingJobs: number
  /** Newest output-file modification of the running shells; their start when unreadable. */
  shellOutputAt: number | undefined
}

/** When a running shell last wrote output: its output file's mtime, else its start. */
async function shellOutputAt(entry: { file?: unknown; time: { started: number } }) {
  if (typeof entry.file !== "string" || !entry.file) return entry.time.started
  try {
    return Math.max(entry.time.started, (await stat(entry.file)).mtimeMs)
  } catch {
    return entry.time.started
  }
}

function isMissingNativeSession(
  error: unknown,
  sessionID: string,
): error is { _tag: "Session.NotFoundError" | "SessionNotFoundError"; sessionID: string } {
  return (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    (error._tag === "Session.NotFoundError" || error._tag === "SessionNotFoundError") &&
    "sessionID" in error &&
    error.sessionID === sessionID
  )
}

/** The newest conversational message is an assistant response that finished and has nothing streaming. */
function completedAssistantTail(messages: readonly NativeMessage[]) {
  const last = messages.findLast(
    (message) =>
      message.type === "assistant" || message.type === "user" || message.type === "synthetic",
  )
  return (
    last?.type === "assistant" &&
    last.time.completed !== undefined &&
    last.finish !== "tool-calls" &&
    !last.content.some(
      (part) =>
        part.type === "tool" &&
        (part.state.status === "running" || part.state.status === "streaming"),
    ) &&
    !abortedByLocationShutdown(last)
  )
}

/**
 * A location reboot aborts the step in flight ("Interaction cancelled because the location shut
 * down", finish "error") and OpenCode resumes the session with a new step moments later. For
 * that window the aborted step is the newest message, but the turn did not end.
 */
function abortedByLocationShutdown(message: Extract<NativeMessage, { type: "assistant" }>) {
  return message.content.some(
    (part) =>
      part.type === "tool" &&
      part.state.status === "error" &&
      /location shut down/i.test(String(part.state.error?.message ?? "")),
  )
}

function pathInside(path: string, directory: string) {
  const base = resolve(directory)
  const target = resolve(path)
  return target === base || target.startsWith(`${base}/`)
}

async function workerObservation(
  client: NativeInboxClient,
  sessionID: string,
  directory?: string,
  requireLocationShells = true,
  confirmedAbsent = false,
): Promise<NativeWorkerObservation> {
  // Location-scoped reads boot an unloaded location (plugin instantiation,
  // watchers) and it is evicted right after. Read location-local inventories only
  // while loaded; unfinished native jobs are read independently below.
  // A host that cannot list loaded locations cannot prove the location is idle:
  // inspect it, never report a false idle.
  const loadedLocations =
    directory !== undefined && typeof client.debug?.location?.list === "function"
      ? await client.debug.location.list()
      : undefined
  const inspectLocation =
    directory !== undefined &&
    (loadedLocations === undefined ||
      loadedLocations.some((location) => resolve(location.directory) === resolve(directory)))
  if (inspectLocation && requireLocationShells && typeof client.shell?.list !== "function")
    throw new Error("Native worker location shell inventory is unavailable")
  // Native jobs outlive a foreground turn and can retain an undelivered result in an unloaded
  // location. Read them before the inbox: consumption moves a result from this ledger to input.
  const jobs = await client.experimental.job.list({ sessionID }).catch((error: unknown) => {
    if (confirmedAbsent && isMissingNativeSession(error, sessionID)) return []
    throw error
  })
  const [active, inbox, permissions, forms, shells] = await Promise.all([
    client.session.active(),
    client.session.inbox.list({ sessionID }).catch((error: unknown) => {
      // Only the already-absent session path can treat its absent inbox as empty.
      // Present-worker reads must retain every inventory failure as unknown.
      if (
        confirmedAbsent &&
        isMissingNativeSession(error, sessionID) &&
        error._tag === "SessionNotFoundError"
      )
        return []
      throw error
    }),
    inspectLocation
      ? client.permission.request.list({ location: { directory } })
      : Promise.resolve(undefined),
    inspectLocation ? client.form.list({ location: { directory } }) : Promise.resolve(undefined),
    inspectLocation && typeof client.shell?.list === "function"
      ? client.shell.list({ location: { directory } })
      : Promise.resolve(undefined),
  ])
  if (
    !Array.isArray(jobs) ||
    !active ||
    typeof active !== "object" ||
    Array.isArray(active) ||
    !Array.isArray(inbox) ||
    (permissions !== undefined && !Array.isArray(permissions.data)) ||
    (forms !== undefined && !Array.isArray(forms.data)) ||
    (shells !== undefined && !Array.isArray(shells.data))
  )
    throw new Error("Native worker execution inventory is unavailable")
  if (
    inspectLocation &&
    (!permissions ||
      !forms ||
      permissions.location.directory !== directory ||
      forms.location.directory !== directory ||
      (requireLocationShells && (!shells || shells.location.directory !== directory)))
  )
    throw new Error("Native worker approval inventory did not match its assigned location")
  const permissionEntries = permissions?.data ?? []
  const formEntries = forms?.data ?? []
  const permissionIDs = permissionEntries
    .filter((entry) => entry.sessionID === sessionID)
    .map((entry) => entry.id)
    .sort()
  const formIDs = formEntries
    .filter((entry) => entry.sessionID === sessionID)
    .map((entry) => entry.id)
    .sort()
  const observedShells = (shells?.data ?? []).filter((entry) => {
    // Shell.Info carries its originating session in caller-supplied metadata.
    // Shared-mode sessions can use the same checkout, so a known foreign shell
    // is not worker activity. Missing/malformed attribution stays conservative.
    const origin = entry.metadata?.sessionID
    return typeof origin !== "string" || !origin.startsWith("ses") || origin === sessionID
  })
  const shellEntries = observedShells.map((entry) => {
    if (
      typeof entry.id !== "string" ||
      typeof entry.status !== "string" ||
      typeof entry.cwd !== "string" ||
      typeof entry.time?.started !== "number"
    )
      throw new Error("Native worker shell inventory is unavailable")
    return `${entry.id}:${entry.status}:${entry.cwd}:${entry.time.started}:${entry.time.completed ?? ""}`
  })
  const running = observedShells.filter(
    (entry) => entry.status === "running" && (!directory || pathInside(entry.cwd, directory)),
  )
  const runningShells = running.length
  const outputTimes = await Promise.all(running.map(shellOutputAt))
  return {
    active: Object.prototype.hasOwnProperty.call(active, sessionID),
    pendingInput: inbox.length > 0,
    inbox: inbox
      .map((entry) => `${entry.id}:${entry.type}:${entry.delivery}`)
      .sort()
      .join("\n"),
    pendingPermissions: permissionIDs.length,
    locationPendingPermissions: permissionEntries.length,
    permissionRequests: permissionIDs.join("\n"),
    pendingForms: formIDs.length,
    locationPendingForms: formEntries.length,
    forms: formIDs.join("\n"),
    shells: shellEntries.sort().join("\n"),
    runningShells,
    pendingJobs: jobs.length,
    shellOutputAt: outputTimes.length ? Math.max(...outputTimes) : undefined,
  }
}

async function activeSessionLineage(
  client: NativeInboxClient,
  rootSessionID: string,
  workspace: string,
): Promise<{ activeRoot: boolean; activeDescendants: string[]; activeAtWorkspace: string[] }> {
  const active = await client.session.active()
  if (!active || typeof active !== "object" || Array.isArray(active))
    throw new Error("Native active-session inventory is unavailable")
  const descendants: string[] = []
  const atWorkspace: string[] = []
  const activeIDs = Object.entries(active).sort(([a], [b]) => a.localeCompare(b))
  for (const [activeID, status] of activeIDs) {
    if (
      !status ||
      typeof status !== "object" ||
      !["idle", "retry", "busy", "running"].includes(status.type)
    )
      throw new Error("Native active-session inventory is contradictory")
    if (activeID === rootSessionID) continue
    const visited = new Set<string>()
    let cursor = await client.session.get({ sessionID: Session.ID.make(activeID) })
    if (resolve(cursor.location.directory) === resolve(workspace)) atWorkspace.push(activeID)
    let descendant = false
    for (let depth = 0; cursor.parentID && depth < 32; depth++) {
      if (cursor.parentID === rootSessionID) {
        descendant = true
        break
      }
      if (visited.has(cursor.parentID))
        throw new Error("Native active-session lineage contains a cycle")
      visited.add(cursor.parentID)
      cursor = await client.session.get({ sessionID: Session.ID.make(cursor.parentID) })
    }
    if (!descendant && cursor.parentID)
      throw new Error("Native active-session lineage exceeds the safe inspection depth")
    if (descendant) descendants.push(activeID)
  }
  return {
    activeRoot: Object.prototype.hasOwnProperty.call(active, rootSessionID),
    activeDescendants: descendants,
    activeAtWorkspace: atWorkspace,
  }
}

async function assertArchitectTarget(
  ctx: Plugin.Context,
  client: NativeInboxClient,
  sessionID: string,
) {
  const target = await client.session.get({ sessionID })
  if (target.projectID !== ctx.location.project.id || target.agent !== "architect")
    throw new Error("Native outcome inbox target is not a same-project Architect session")
  return target
}

function inboxEntry(
  entry: Awaited<ReturnType<NativeInboxClient["session"]["inbox"]["list"]>>[number],
) {
  const metadata =
    entry.type === "synthetic" || entry.type === "user" ? entry.payload.metadata : undefined
  return {
    id: entry.id,
    type: entry.type,
    ...("delivery" in entry ? { delivery: entry.delivery } : {}),
    ...(metadata ? { metadata } : {}),
  } satisfies OutcomeInboxEntry
}

function architectSourceResult(
  message: Awaited<ReturnType<NativeInboxClient["message"]["list"]>>["data"][number],
): ArchitectSourceResult | undefined {
  if (message.type !== "assistant") return undefined
  const toolCounts = { running: 0, completed: 0, failed: 0, other: 0 }
  for (const part of message.content ?? []) {
    if (part.type !== "tool") continue
    switch (part.state.status) {
      case "running":
      case "streaming":
        toolCounts.running++
        break
      case "completed":
        toolCounts.completed++
        break
      case "error":
        toolCounts.failed++
        break
      default:
        toolCounts.other++
    }
  }
  const finish = message.finish ?? null
  const state =
    message.error || finish === "error" || toolCounts.failed > 0
      ? "failed"
      : message.time?.completed === undefined || toolCounts.running > 0 || toolCounts.other > 0
        ? "running"
        : "completed"
  // Return only a bounded status projection; never retain tool inputs/outputs or reasoning.
  const result = { state, finish, toolCounts } satisfies ArchitectSourceResult
  return result
}

/** Keep only the latest provider failure needed for retry routing; never retain response bodies. */
const RETRYABLE_PROVIDER_FAILURE_TYPES = new Set([
  "provider.auth",
  "provider.chatgpt-limit",
  "provider.budget-limit",
  "provider.model-budget-limit",
])

export function nativeProviderFailure(
  message: NativeMessage | undefined,
): NativeProviderFailure | undefined {
  if (
    message?.type !== "idle" ||
    !message.error ||
    !RETRYABLE_PROVIDER_FAILURE_TYPES.has(message.error.type)
  )
    return undefined
  const stats = privacyStats()
  return {
    type: safeText(message.error.type, stats, 160),
    message: safeText(message.error.message, stats, 320),
    ...(message.error.status === undefined ? {} : { status: message.error.status }),
    ...(message.error.retryAfterMs === undefined
      ? {}
      : { retryAfterMs: message.error.retryAfterMs }),
  }
}

/** A message as the host's message list returns it: plain JSON, times in epoch milliseconds. */
type NativeMessage = Awaited<ReturnType<NativeInboxClient["message"]["list"]>>["data"][number]

type NativeSessionInfo = Effect.Success<ReturnType<Plugin.Context["session"]["get"]>>

function sessionIdentity(value: NativeSessionInfo) {
  return JSON.stringify({
    id: value.id,
    parentID: value.parentID,
    projectID: value.projectID,
    agent: value.agent,
    attemptID: value.metadata?.lazersAttemptID,
    directory: value.location.directory,
    archived: value.time.archived !== undefined,
  })
}

function sessionExecutionState(value: NativeSessionInfo) {
  return JSON.stringify({
    busy: value.time.busy ? DateTime.toEpochMillis(value.time.busy) : 0,
    idle: value.time.idle ? DateTime.toEpochMillis(value.time.idle) : 0,
    outcome: value.outcome,
    archived: value.time.archived !== undefined,
    // The session's own change stamp moves when a message lands. The one turn read sits between
    // the session reads, so an input that arrives during it shows up here and the observation
    // is unstable, rather than pairing the new input with the previous turn's outcome.
    updated: value.time.updated ? DateTime.toEpochMillis(value.time.updated) : 0,
  })
}

/** The reads that bracket one observation disagree: the worker changed while it was being read. */
function observationChanged(input: {
  before: NativeWorkerObservation
  after: NativeWorkerObservation
  session: NativeSessionInfo
  middle: NativeSessionInfo
  latest: NativeSessionInfo
}) {
  const { before, after, session, middle, latest } = input
  return (
    before.active !== after.active ||
    before.inbox !== after.inbox ||
    before.permissionRequests !== after.permissionRequests ||
    before.forms !== after.forms ||
    before.shells !== after.shells ||
    sessionIdentity(session) !== sessionIdentity(middle) ||
    sessionIdentity(middle) !== sessionIdentity(latest) ||
    sessionExecutionState(session) !== sessionExecutionState(middle) ||
    sessionExecutionState(middle) !== sessionExecutionState(latest)
  )
}

/** The assistant reply that followed the current input is still streaming or waiting on tools. */
function replyUnfinished(response: Extract<NativeMessage, { type: "assistant" }> | undefined) {
  return (
    response !== undefined &&
    (response.time.completed === undefined ||
      response.finish === "tool-calls" ||
      response.content.some(
        (part) =>
          part.type === "tool" &&
          (part.state.status === "running" || part.state.status === "streaming"),
      ))
  )
}

/** The current input's position in the context, its latest reply, and the turn's idle marker. */
function turnAfterInput(messages: readonly NativeMessage[], currentInputID: string | undefined) {
  const lastInputIndex = messages.reduce(
    (index, message, current) =>
      message.id === currentInputID && (message.type === "user" || message.type === "synthetic")
        ? current
        : index,
    -1,
  )
  const response = currentInputID
    ? [...messages.slice(lastInputIndex + 1)]
        .reverse()
        .find(
          (message): message is Extract<NativeMessage, { type: "assistant" }> =>
            message.type === "assistant",
        )
    : undefined
  const terminalMarker =
    lastInputIndex >= 0
      ? messages.slice(lastInputIndex + 1).findLast((message) => message.type === "idle")
      : undefined
  return { response, terminalMarker }
}

function nativeTurnState(input: {
  currentInputID: string | undefined
  interrupted: boolean
  response: unknown
  failedBeforeResponse: boolean
  unfinishedAssistant: boolean
}): "pending" | "completed" | "interrupted" | "unknown" {
  if (input.currentInputID === undefined) return "unknown"
  if (input.interrupted) return "interrupted"
  if (input.response === undefined && !input.failedBeforeResponse) return "pending"
  return input.unfinishedAssistant ? "interrupted" : "completed"
}

/** The host-shaped message list the runner reads; a compacted window may need the retained input first. */
function hostMessage(message: NativeMessage): RunnerHostMessage {
  return {
    id: message.id,
    ...(message.type === "synthetic" ? { type: "synthetic" } : {}),
    ...(message.type === "compaction" && message.reason === "manual"
      ? { compaction: message.status }
      : {}),
    ...(message.metadata ? { metadata: message.metadata } : {}),
    text:
      message.type === "user" || message.type === "synthetic"
        ? message.text
        : message.type === "assistant"
          ? message.content
              .filter((part) => part.type === "text")
              .map((part) => part.text)
              .join("\n")
          : "",
  }
}

function hostMessages(messages: readonly NativeMessage[]) {
  return messages.map(hostMessage)
}

function continuesNativeAssignment(message: NativeMessage) {
  if (message.type !== "synthetic") return false
  const metadata = message.metadata
  if (metadata?.notice === "restart") return true
  // The pinned host supplies a job ID for tool notifications, not user-run shell results.
  return (
    metadata?.source === "shell" &&
    typeof metadata.jobID === "string" &&
    metadata.jobID.length > 0 &&
    typeof metadata.shellID === "string" &&
    metadata.shellID.length > 0 &&
    (metadata.state === "completed" || metadata.state === "cancelled" || metadata.state === "error")
  )
}

/**
 * Keep the current input's messages and trace shell job and restart continuations back to
 * their assignment without retaining earlier turns' message bodies.
 */
async function currentTurn(client: NativeInboxClient, sessionID: string) {
  const newestFirst: NativeMessage[] = []
  const restartInputs: string[] = []
  let foundInput = false
  const seen = new Set<string>()
  let cursor: string | undefined
  for (;;) {
    const page = await client.message.list({
      sessionID,
      limit: HOST_MESSAGE_PAGE_SIZE,
      ...hostPage("desc", cursor),
    })
    for (const message of page.data) {
      if (!foundInput) newestFirst.push(message)
      if (!isNativeInput(message)) continue
      if (foundInput) restartInputs.push(message.id)
      if (!continuesNativeAssignment(message))
        return { messages: newestFirst.reverse(), restartInputs }
      foundInput = true
    }
    const next = page.cursor.next
    if (!next || seen.has(next)) return { messages: newestFirst.reverse(), restartInputs }
    seen.add(next)
    cursor = next
  }
}

function sessionUsage(latest: NativeSessionInfo) {
  return {
    usage: {
      input: latest.tokens.input,
      output: latest.tokens.output,
      reasoning: latest.tokens.reasoning,
      cacheRead: latest.tokens.cache.read,
      cacheWrite: latest.tokens.cache.write,
      provenance: "OpenCode 2.2.5 session.get cumulative token snapshot",
    },
    tokens:
      latest.tokens.input +
      latest.tokens.output +
      latest.tokens.reasoning +
      latest.tokens.cache.read +
      latest.tokens.cache.write,
  }
}

/**
 * Prompt size of the newest assistant request: what the model was actually sent, not the
 * session's cumulative token spend. Absent when no assistant message reports tokens.
 */
export function latestContextTokens(messages: readonly NativeMessage[]): number | undefined {
  const last = messages.findLast((message) => message.type === "assistant" && message.tokens)
  if (last?.type !== "assistant" || !last.tokens) return undefined
  return last.tokens.input + last.tokens.cache.read + last.tokens.cache.write
}

/** The last provider request or completion, independent of session lifecycle/control markers. */
function latestModelActivity(messages: readonly NativeMessage[]): number | undefined {
  const assistant = messages.findLast((message) => message.type === "assistant")
  if (!assistant) return undefined
  const times = [assistant.time.created, assistant.time.completed]
    .filter((value): value is NonNullable<typeof value> => value !== undefined)
    .map((value) => (typeof value === "number" ? value : DateTime.toEpochMillis(value)))
  return times.length ? Math.max(...times) : undefined
}

/**
 * An Architect's prompt size from its newest assistant requests: one descending page of the
 * assistant-only list, never the conversation. The newest request may not report tokens yet,
 * so the page holds a few.
 */
async function architectContextTokens(client: NativeInboxClient, sessionID: string) {
  const page = await client.message.list({
    sessionID,
    type: "assistant",
    order: "desc",
    limit: 8,
  })
  const messages = [...page.data].reverse()
  return {
    contextTokens: latestContextTokens(messages),
    activityAt: latestModelActivity(messages),
  }
}

function hostSessionView(input: {
  latest: NativeSessionInfo
  active: boolean
  contradicted: boolean
  observationUnstable: boolean
  pendingInput: boolean
  pendingPermissions: number
  pendingForms: number
  turn:
    | { inputID: string | null; state: "pending" | "completed" | "interrupted" | "unknown" }
    | undefined
  runningShells: number
  pendingJobs: number
  activeChildren: number
  shellOutputAt: number | undefined
  idleAt: number
  busyAt: number
  outcome: NativeSessionInfo["outcome"] | "interrupted"
  providerFailure: NativeProviderFailure | undefined
  messages: readonly NativeMessage[]
  /** Cumulative tool calls of the whole session, not just the current turn. */
  tools: number
  detailed: boolean
  contextTokens: number | undefined
  modelActivityAt: number | undefined
}) {
  const { latest, active, contradicted, observationUnstable, pendingInput } = input
  const { pendingPermissions, pendingForms, turn, idleAt, busyAt } = input
  return {
    id: latest.id,
    createdAt: latest.time.created && DateTime.toEpochMillis(latest.time.created),
    parentID: latest.parentID,
    projectID: latest.projectID,
    directory: latest.location.directory,
    agent: latest.agent,
    metadata: latest.metadata,
    archived: latest.time.archived !== undefined,
    busy: active,
    ...(contradicted ? { staleActive: { cause: "completed-turn" } } : {}),
    ...(!observationUnstable || pendingInput ? { pendingInput } : {}),
    ...(!observationUnstable || pendingPermissions ? { pendingPermissions } : {}),
    ...(!observationUnstable || pendingForms ? { pendingForms } : {}),
    ...(observationUnstable ? { observationUnstable: true } : {}),
    ...(turn ? { turn } : {}),
    runningShells: input.runningShells,
    activeChildren: input.activeChildren,
    pendingJobs: input.pendingJobs,
    ...(input.shellOutputAt === undefined ? {} : { shellOutputAt: input.shellOutputAt }),
    ...(idleAt ? { idleAt } : {}),
    ...sessionActivity(latest.agent, input.modelActivityAt, busyAt, idleAt),
    outcome: input.outcome,
    ...(input.providerFailure ? { providerFailure: input.providerFailure } : {}),
    model: latest.model,
    ...sessionUsage(latest),
    ...(input.contextTokens === undefined ? {} : { contextTokens: input.contextTokens }),
    tools: input.tools,
    // Subscription billing is not a dated equivalent API estimate.
    cost: null,
    // A compacted window can omit the real input's review binding. Read that
    // exact retained input without replaying history or changing turn evidence.
    messages: hostMessages(input.messages),
    ...(input.detailed
      ? { turnAssistants: input.messages.filter((message) => message.type === "assistant").length }
      : {}),
  }
}

type NativeRunnerHost = RunnerHost &
  Required<Pick<RunnerHost, "completionInput">> & {
    connected<A>(operation: (client: NativeInboxClient) => Promise<A>): Promise<A>
    retainedInputID(sessionID: string): Promise<string | undefined>
    nativeProjectCanonicalDirectory(projectID: string): Promise<string | undefined>
    messages: HostMessageClient
    message(sessionID: string, messageID: string): Promise<RunnerHostMessage | undefined>
  }

export function nativeHost(
  ctx: Plugin.Context,
  repository: TaskRepository,
  dependencies: NativeInboxDependencies = nativeInboxDependencies,
  workerAgentSetup?: WorkerAgentWorktreeSetup,
): NativeRunnerHost {
  let connected: NativeInboxClient | undefined
  let connecting: Promise<NativeInboxClient> | undefined
  const invalidate = (client: NativeInboxClient) => {
    if (connected === client) connected = undefined
  }
  const connectedClient = async () => {
    if (connected) return connected
    if (connecting) return connecting
    connecting = (async () => {
      const endpoint = await dependencies.discover({ version: ctx.app.version })
      if (!endpoint)
        throw new Error(`Native outcome inbox is unavailable for OpenCode ${ctx.app.version}`)
      const client = dependencies.make(endpoint)
      await assertNativeProcess(ctx, client, dependencies)
      return client
    })()
    try {
      connected = await connecting
      return connected
    } finally {
      connecting = undefined
    }
  }
  const runNative = async <A>(client: NativeInboxClient, operation: () => Promise<A>) => {
    try {
      return await operation()
    } catch (error) {
      invalidate(client)
      throw error
    }
  }
  const recordedWorkerPolicy = (attemptID: string, sessionID: string) =>
    repository.read(
      (db) =>
        db
          .query<{ policy: string }, [string, string]>(
            "SELECT policy FROM runner_attempts WHERE id=? AND session_id=?",
          )
          .get(attemptID, sessionID)?.policy,
    )
  // Both first assignments and follow-ups carry the scheduler's durable native input ID.
  // The binding-specific checks must also hold after a native move.
  const dispatchTaskInput = async (
    input:
      | Parameters<RunnerHost["prompt"]>[0]
      | Parameters<NonNullable<RunnerHost["promptIntegrationReview"]>>[0],
  ) => {
    const currentPolicy = () =>
      "attemptID" in input && input.attemptID !== undefined
        ? repository.read(
            (db) =>
              db
                .query<{ policy: string }, [string, string, string]>(
                  "SELECT policy FROM runner_task_bindings WHERE id=? AND session_id=? AND message_id=? AND state='preparing'",
                )
                .get(input.attemptID!, input.sessionID, input.id)?.policy,
          )
        : undefined
    const review = "reviewID" in input
    const sessionID = await placeNativeSession(ctx, {
      sessionID: input.sessionID,
      directory: input.directory,
      matches: (session) =>
        review
          ? session.id === input.sessionID &&
            session.projectID === ctx.location.project.id &&
            session.agent === Agent.ID.make("auditor") &&
            session.metadata?.lazersIntegrationReviewID === input.reviewID &&
            session.time.archived === undefined &&
            sameNativeModel(session.model, input.model)
          : input.attemptID === undefined ||
            promptMatchesAttempt(session, input, ctx.location.project.id, currentPolicy()),
      identityError: review
        ? "Integration review prompt target is not the exact registered Auditor session"
        : "Worker prompt target is not the exact assigned session and route",
      locationError: review
        ? "Integration review Auditor session is not in its review worktree"
        : "Worker session is not in its assigned worktree",
      ...(!review && input.moveIfNeeded === false
        ? { unmovableError: "Retained worker is not in its assigned worktree; refusing to move it" }
        : {}),
    })
    if (!review) {
      // The former eager skill adapter wrote this entry on worker sessions.
      await Effect.runPromise(
        ctx.session.instructions.entry.remove({ sessionID, key: "lazers-required-skills" }),
      )
    }
    if (!review && input.attemptID !== undefined && !currentPolicy())
      throw new Error("Worker prompt binding changed before admission")
    await Effect.runPromise(
      ctx.session.prompt({
        sessionID,
        id: SessionMessage.ID.make(input.id),
        text: input.text,
        ...(review ? { metadata: { lazersIntegrationReviewID: input.reviewID } } : {}),
      }),
    )
  }
  /** The attempt's own worker session in its assigned worktree, or the given refusal. */
  const assertOwnedWorker = async (
    input: { sessionID: string; attemptID: string; directory: string; agent?: string },
    refusal: string,
    allowArchived = false,
  ) => {
    const sessionID = Session.ID.make(input.sessionID)
    const session = await Effect.runPromise(ctx.session.get({ sessionID }))
    const policy = recordedWorkerPolicy(input.attemptID, input.sessionID)
    if (
      session.id !== input.sessionID ||
      !policy ||
      !matchesAttemptWorkerAgent(session.agent, policy) ||
      (input.agent !== undefined && session.agent !== input.agent) ||
      session.projectID !== ctx.location.project.id ||
      session.location.directory !== input.directory ||
      session.metadata?.lazersAttemptID !== input.attemptID ||
      (!allowArchived && session.time.archived !== undefined)
    )
      throw new Error(refusal)
    return sessionID
  }
  const observeWorker = (
    client: NativeInboxClient,
    sessionID: string,
    directory?: string,
    confirmedAbsent = false,
  ) =>
    runNative(client, () => workerObservation(client, sessionID, directory, true, confirmedAbsent))
  const retainedInputID = async (sessionID: string) => {
    const client = await connectedClient()
    return runNative(client, () => retainedNativeInputID(client, sessionID))
  }
  const nativeProjectCanonicalDirectory = async (projectID: string) => {
    const client = await connectedClient()
    await runNative(client, () => assertNativeProcess(ctx, client, dependencies))
    return runNative(client, () => projectCanonicalDirectory(client, projectID))
  }
  const readNativeProjectRevision = (client: NativeInboxClient) =>
    observeNativeProjectRevision({
      projectID: ctx.location.project.id,
      projectDirectory: repository.projectDirectory,
      assertNativeProcess: () =>
        runNative(client, () => assertNativeProcess(ctx, client, dependencies)),
      readProjects: () => {
        if (typeof client.project?.list !== "function")
          throw new Error("Native project inventory is unavailable")
        return runNative(client, () => client.project!.list({ archived: true }))
      },
    })
  const registeredGitWorktree = async (client: NativeInboxClient, directory: string) => {
    if (typeof client.worktree?.list !== "function") return false
    const trees = await runNative(client, () =>
      client.worktree!.list({ projectID: ctx.location.project.id }),
    )
    return (
      Array.isArray(trees) &&
      trees.some((tree) => tree.directory === directory && tree.strategy === "git")
    )
  }
  const mappings = new ModelMappingStore(repository)
  /** The host's message list over the shared native connection, for cursor reads. */
  const messages: HostMessageClient = {
    message: {
      list: async (input) => {
        const client = await connectedClient()
        return runNative(client, () => client.message.list(input))
      },
    },
  }
  const host: NativeRunnerHost = {
    async connected(operation) {
      const client = await connectedClient()
      return runNative(client, () => operation(client))
    },
    messages,
    switchModel: (input) => switchOwnedNativeModel(ctx, host, input),
    retainedInputID,
    nativeProjectCanonicalDirectory,
    async workerModel(agentID = "implementor") {
      const agent = await Effect.runPromise(
        ctx.agent.get({
          agentID: Agent.ID.make(agentID),
          location: { directory: repository.projectDirectory },
        }),
      )
      // Canonical native config can override transforms, and the canonical location does not
      // project custom definitions at all. Pass the configured route explicitly to dispatch.
      const customRoute = !isWorkerAgent(agentID) ? mappings.agentRoute(agentID) : null
      return customRoute?.route ?? agent.data.model
    },
    async workerAgentDefinition(agentID) {
      return requireCanonicalWorkerAgent(ctx, agentID, repository.projectDirectory)
    },
    async worktree(input) {
      const create = {
        projectID: ctx.location.project.id,
        // Worktree creation belongs to the canonical project even when this
        // plugin invocation is hosted from a disposable participant tree.
        from: AbsolutePath.make(repository.projectDirectory),
        branch: input.base,
        directory: AbsolutePath.make(dirname(input.directory)),
        name: basename(input.directory),
      }
      const cachePlan: NativeNoStartCachePlan<NativeInboxClient> | undefined =
        await prepareNativeNoStartCachePlan({
          sourceDirectory: create.from,
          directory: create.directory,
          branch: create.branch,
          repository,
          pluginOption: ctx.options?.worktreeCopyOnWrite,
          getClient: connectedClient,
          readRevision: readNativeProjectRevision,
        })
      let operation: ReturnType<typeof ctx.worktree.create>
      try {
        operation = ctx.worktree.create(create)
      } catch (error) {
        throw new Error(error instanceof Error ? error.message || String(error) : String(error), {
          cause: error,
        })
      }
      const exit = await Effect.runPromiseExit(operation)
      if (Exit.isSuccess(exit)) {
        const directory = exit.value.directory
        await seedNativeTaskWorktreeCache({
          plan: cachePlan,
          directory,
          repository,
          pluginOption: ctx.options?.worktreeCopyOnWrite,
          registeredGitWorktree,
          readRevision: readNativeProjectRevision,
        })
        return directory
      }
      const [reason] = exit.cause.reasons
      if (exit.cause.reasons.length === 1 && reason && Cause.isFailReason(reason)) {
        const evidence = nativeWorktreeFailureEvidence(reason.error)
        if (evidence) throw new NativeWorktreeCreationFailure(evidence)
      }
      const failure = Cause.squash(exit.cause)
      throw new Error(
        failure instanceof Error ? failure.message || String(failure) : String(failure),
        {
          cause: failure,
        },
      )
    },
    async worktrees() {
      await Effect.runPromise(ctx.worktree.refresh({ projectID: ctx.location.project.id }))
      return (
        await Effect.runPromise(ctx.worktree.list({ projectID: ctx.location.project.id }))
      ).map((entry) => entry.directory)
    },
    async observeWorktreeActivity(directory) {
      const client = await connectedClient()
      return runNative(client, async () => {
        await assertNativeProcess(ctx, client, dependencies)
        const observation = await observeNativeWorktreeActivity(
          client,
          directory,
          (sessionID, workspace) => workerObservation(client, sessionID, workspace),
        )
        await assertNativeProcess(ctx, client, dependencies)
        return observation
      })
    },
    async removeWorktree(directory) {
      await Effect.runPromise(
        ctx.worktree.remove({
          projectID: ctx.location.project.id,
          directory: AbsolutePath.make(directory),
          force: false,
        }),
      )
    },
    async retireWorktreeLocation(directory): Promise<WorktreeLocationRetirement> {
      const target = resolve(directory)
      if (
        target === resolve(ctx.location.directory) ||
        target === resolve(repository.projectDirectory)
      )
        return "current-location"
      let observedClient: NativeInboxClient | undefined
      try {
        const client = await connectedClient()
        observedClient = client
        const loaded = await runNative(client, () => client.debug.location.list())
        if (!loaded.some((location) => resolve(location.directory) === target)) return "not-loaded"

        const active = await runNative(client, () => client.session.active())
        if (!active || typeof active !== "object" || Array.isArray(active)) return "unavailable"
        for (const [sessionID, status] of Object.entries(active)) {
          if (!status || status.type !== "running") return "unavailable"
          const session = await runNative(client, () =>
            client.session.get({ sessionID: Session.ID.make(sessionID) }),
          )
          if (resolve(session.location.directory) === target) return "active-session"
        }

        const current = await runNative(client, () => client.debug.location.list())
        if (!current.some((location) => resolve(location.directory) === target)) return "not-loaded"
        await runNative(client, () =>
          client.debug.location.evict({ location: { directory: target } }),
        )
        const after = await runNative(client, () => client.debug.location.list())
        return after.some((location) => resolve(location.directory) === target)
          ? "unavailable"
          : "evicted"
      } catch {
        // Eviction can dispose its location before the response reaches us.
        // Confirm the postcondition rather than retaining a completed cleanup.
        const client = observedClient
        if (client)
          try {
            const after = await runNative(client, () => client.debug.location.list())
            if (!after.some((location) => resolve(location.directory) === target))
              return "not-loaded"
          } catch {
            // An unreadable inventory cannot confirm retirement.
          }
        return "unavailable"
      }
    },
    async session(id, options) {
      const client = await connectedClient()
      const detailed = options?.messages === true
      if (detailed) await runNative(client, () => assertNativeProcess(ctx, client, dependencies))
      const readSession = () =>
        runNative(client, () =>
          Effect.runPromise(
            ctx.session.get({ sessionID: Session.ID.make(id) }).pipe(
              Effect.catch((error) => {
                // In-process core and HTTP protocol expose different pinned tags.
                if (isMissingNativeSession(error, id)) return Effect.succeed(null)
                return Effect.fail(error)
              }),
            ),
          ),
        )
      const session = await readSession()
      if (!session) {
        const before = await observeWorker(client, id, undefined, true)
        if (detailed) await runNative(client, () => assertNativeProcess(ctx, client, dependencies))
        if (before.active || before.pendingInput)
          throw new Error("Native worker session is absent while execution or input is observed")
        return null
      }

      const before = await observeWorker(client, id, session.location.directory)
      const middle = detailed ? await readSession() : session
      if (!middle) {
        const after = await observeWorker(client, id, session.location.directory)
        if (before.active || after.active || before.pendingInput || after.pendingInput)
          throw new Error("Native worker session disappeared during execution observation")
        return null
      }
      const after = detailed ? await observeWorker(client, id, middle.location.directory) : before
      // One bounded read serves the whole observation: the session reads and the two worker
      // inventories around it already expose a change of input, execution or ownership.
      const history = detailed ? await runNative(client, () => currentTurn(client, id)) : undefined
      const messages = history?.messages ?? []
      const currentInputID = messages.find(isNativeInput)?.id
      // Cumulative across turns: the tool tally keeps its own cursor, so a quiet session costs
      // its tail page and a restart resumes from the stored count.
      const tools = detailed
        ? await runNative(client, async () => {
            installHostMessageSchema(repository)
            return sessionToolCount(repository, client, id)
          })
        : 0
      const latest = detailed ? await readSession() : session
      if (detailed) await runNative(client, () => assertNativeProcess(ctx, client, dependencies))
      if (!latest) {
        if (before.active || after.active || before.pendingInput || after.pendingInput)
          throw new Error("Native worker session disappeared during execution observation")
        return null
      }
      // Read the native idle marker only after a failed turn. The bounded projection supports
      // both Architect routing and task failure diagnostics without adding reads to heartbeats.
      const providerFailure =
        latest.outcome === "failed"
          ? nativeProviderFailure(
              detailed
                ? (messages.at(-1) ?? (await runNative(client, () => latestTurn(client, id))))
                : await runNative(client, () => latestTurn(client, id)),
            )
          : undefined

      const observationUnstable =
        detailed &&
        observationChanged({
          before,
          after,
          session,
          middle,
          latest,
        })
      const reportedActive = before.active || after.active
      const pendingInput = before.pendingInput || after.pendingInput
      const pendingPermissions = Math.max(before.pendingPermissions, after.pendingPermissions)
      const pendingForms = Math.max(before.pendingForms, after.pendingForms)
      const busyAt = latest.time.busy ? DateTime.toEpochMillis(latest.time.busy) : 0
      const idleAt = latest.time.idle ? DateTime.toEpochMillis(latest.time.idle) : 0
      const { response, terminalMarker } = turnAfterInput(detailed ? messages : [], currentInputID)
      const unfinishedAssistant = replyUnfinished(response)
      const pendingInteraction = pendingPermissions > 0 || pendingForms > 0
      // Live background activity: read from the host now, never from a hook report.
      const runningShells = Math.max(before.runningShells, after.runningShells)
      const outputTimes = [before.shellOutputAt, after.shellOutputAt].filter(
        (value): value is number => value !== undefined,
      )
      const lineage = await runNative(client, () =>
        activeSessionLineage(client, id, latest.location.directory),
      )
      const activeChildren = lineage.activeDescendants.length
      const pendingJobs = Math.max(before.pendingJobs, after.pendingJobs)
      // `session.active()` can keep listing a session whose execution is gone. A completed
      // assistant tail is not enough to call it interrupted: until OpenCode emits the idle
      // marker, keep the worker active/unknown so an old busy timestamp cannot manufacture a
      // terminal interruption. An explicit interrupted marker still settles the turn.
      const canUseCompletedTail =
        !pendingInput &&
        pendingPermissions === 0 &&
        pendingForms === 0 &&
        !observationUnstable &&
        (!reportedActive || (runningShells === 0 && activeChildren === 0))
      const completedTail =
        canUseCompletedTail && (detailed || (reportedActive && pendingJobs > 0))
          ? completedAssistantTail(
              detailed ? messages : await runNative(client, () => latestMessages(client, id)),
            )
          : false
      const contradicted =
        reportedActive &&
        completedTail &&
        (detailed ? terminalMarker !== undefined : idleAt > 0 && idleAt >= busyAt)
      const active = reportedActive && !contradicted
      // The host ends an interrupted turn with an `interrupted` idle marker after the input; the
      // reply it cut off is completed (finish "error"), so the marker is the turn's own record.
      const interrupted =
        !active &&
        !pendingInput &&
        !pendingInteraction &&
        !observationUnstable &&
        (terminalMarker?.outcome === "interrupted" ||
          (!completedTail && (busyAt > idleAt || unfinishedAssistant)))
      // Provider admission can fail before OpenCode creates an assistant message.
      const failedBeforeResponse =
        response === undefined &&
        latest.outcome === "failed" &&
        terminalMarker?.outcome === "failed" &&
        idleAt > 0 &&
        terminalMarker.time.created === idleAt
      const turn = options?.messages
        ? {
            inputID: currentInputID ?? null,
            ...(history?.restartInputs.length ? { restartInputs: history.restartInputs } : {}),
            state: nativeTurnState({
              currentInputID,
              interrupted,
              response,
              failedBeforeResponse,
              unfinishedAssistant,
            }),
          }
        : undefined
      const outcome =
        active || pendingInput || pendingInteraction || observationUnstable || pendingJobs > 0
          ? undefined
          : interrupted
            ? "interrupted"
            : latest.outcome
      // An Architect's routing needs its prompt size, which the cumulative usage cannot give.
      const context =
        latest.agent === "architect"
          ? await runNative(client, () => architectContextTokens(client, id)).catch(() => undefined)
          : undefined
      return hostSessionView({
        latest,
        contextTokens: context?.contextTokens,
        modelActivityAt: context?.activityAt,
        active,
        contradicted,
        observationUnstable,
        pendingInput,
        pendingPermissions,
        pendingForms,
        turn,
        runningShells,
        activeChildren,
        pendingJobs,
        shellOutputAt: outputTimes.length ? Math.max(...outputTimes) : undefined,
        idleAt,
        busyAt,
        outcome,
        providerFailure,
        messages,
        tools,
        detailed,
      })
    },
    async completionInput(sessionID, assistantID) {
      const client = await connectedClient()
      const turn = await runNative(client, () => currentTurn(client, sessionID))
      const inputID = turn.messages.find(isNativeInput)?.id
      if (
        inputID &&
        turn.messages.some((message) => message.type === "assistant" && message.id === assistantID)
      )
        return { inputID, restartInputs: turn.restartInputs }
    },
    async earlierAssistantText(sessionID, skip) {
      const client = await connectedClient()
      const page = await runNative(client, () =>
        client.message.list({ sessionID, type: "assistant", order: "desc", limit: skip + 1 }),
      )
      const earlier = page.data.length === skip + 1 ? page.data[skip] : undefined
      return earlier ? hostMessage(earlier).text || undefined : undefined
    },
    async message(sessionID, messageID) {
      const client = await connectedClient()
      try {
        const found = await runNative(client, () =>
          client.session.message.get({ sessionID, messageID: SessionMessage.ID.make(messageID) }),
        )
        return found.id === messageID ? hostMessage(found) : undefined
      } catch (error) {
        const tag = (error as { _tag?: string } | null)?._tag
        // An absent message, or an absent session, holds no such message.
        if (
          tag === "MessageNotFoundError" ||
          tag === "SessionNotFoundError" ||
          tag === "Session.NotFoundError"
        )
          return undefined
        throw error
      }
    },
    async requestCompaction(sessionID, controlID, stillEligible) {
      const client = await connectedClient()
      const inbox = await runNative(client, () => client.session.inbox.list({ sessionID }))
      if (inbox.length || !stillEligible()) return
      await Effect.runPromise(
        ctx.session.compact({
          sessionID: Session.ID.make(sessionID),
          id: SessionMessage.ID.make(controlID),
          delivery: "queue",
        }),
      )
    },
    async retireIntegratedWorker(input) {
      if (
        input.projectID !== ctx.location.project.id ||
        !sameCanonicalProjectDirectory(repository.projectDirectory, ctx.location.project.canonical)
      )
        throw new Error("Integrated worker cleanup is not bound to this canonical project")
      const assignment = repository.read((db) =>
        db
          .query<{ policy: string; plan_body: string }, [string, string]>(
            `SELECT a.policy,p.body AS plan_body FROM runner_attempts a
             JOIN runner_plans p ON p.id=a.plan_id WHERE a.id=? AND a.session_id=?`,
          )
          .get(input.attemptID, input.sessionID),
      )
      if (
        !assignment ||
        attemptWorkerAgent(assignment.policy, assignment.plan_body) !== input.agentID
      )
        throw new Error("Integrated worker cleanup does not match the attempt's recorded agent")
      const client = await connectedClient()
      await runNative(client, () => assertNativeProcess(ctx, client, dependencies))
      await runNative(client, async () => {
        const read = () => client.session.get({ sessionID: Session.ID.make(input.sessionID) })
        if (input.stillRetired) {
          const session = await read().catch((error: unknown) => {
            if (isMissingNativeSession(error, input.sessionID)) return null
            throw error
          })
          if (!session || session.time.archived !== undefined) return
        }
        const observe = async () => {
          const session = await read()
          const projectMatches = await nativeProjectMatches(
            client,
            repository.projectDirectory,
            input.projectID,
            session.projectID,
          )
          const [active, inventory, daemonShells] = await Promise.all([
            activeSessionLineage(client, input.sessionID, input.workspace),
            workerObservation(client, input.sessionID, input.workspace),
            input.stillRetired ? daemonShellsInWorkspace(client, input.workspace) : [],
          ])
          if (daemonShells.length)
            throw new Error("Native daemon shell is running in the worker workspace")
          const after = await read()
          if (
            !nativeWorkerIdentityMatches(session, input, after, projectMatches) ||
            nativeWorkerHasUnsettledActivity(active, inventory)
          )
            throw new Error(
              "Integrated worker or its workspace still has unsettled native activity",
            )
          return session
        }
        const before = await observe()
        if (before.time.archived === undefined) {
          if (input.stillRetired && !input.stillRetired())
            throw new Error("Worker has a current task assignment")
          await client.session.update({ sessionID: input.sessionID, archived: true })
        }
        const after = await observe()
        if (
          after.time.archived === undefined ||
          before.time.busy !== after.time.busy ||
          before.time.idle !== after.time.idle
        )
          throw new Error("Integrated worker archival or idle state could not be confirmed")
      })
    },
    async waitForSession(sessionID) {
      await Effect.runPromise(ctx.session.wait({ sessionID: Session.ID.make(sessionID) }))
    },
    async outcomeInbox(sessionID) {
      const client = await connectedClient()
      await runNative(client, () => assertArchitectTarget(ctx, client, sessionID))
      const entries = await runNative(client, () => client.session.inbox.list({ sessionID }))
      return entries.map(inboxEntry)
    },
    async resumeOutcome(ownership, stillAllowed) {
      const sessionID = Session.ID.make(ownership.lazersSessionID)
      if (
        !sameProject(ownership.lazersProjectID, ctx.location.project.id) ||
        ownership.lazersProjectDirectory !== repository.projectDirectory
      )
        return false
      const client = await connectedClient()
      const target = await runNative(client, () => assertArchitectTarget(ctx, client, sessionID))
      if (target.revert) return false
      const inbox = await runNative(client, () => client.session.inbox.list({ sessionID }))
      const entry = inbox.find((candidate) => candidate.id === ownership.lazersMessageID)
      if (entry?.type !== "synthetic" || !isOwnedQueuedOutcome(inboxEntry(entry), ownership))
        return false
      const active = await runNative(client, () => client.session.active())
      if (Object.hasOwn(active, sessionID) || !stillAllowed()) return false
      await runNative(client, () =>
        client.session.synthetic({
          sessionID,
          id: entry.id,
          text: entry.payload.text,
          description: entry.payload.description,
          metadata: entry.payload.metadata,
          delivery: "queue",
          resume: true,
        }),
      )
      return true
    },
    async architectInputPage(sessionID, cursor, known): Promise<ArchitectInputPage> {
      const client = await connectedClient()
      const target = await runNative(client, () => assertArchitectTarget(ctx, client, sessionID))
      const inbox = await runNative(client, () => client.session.inbox.list({ sessionID }))
      const observation = Number.isFinite(target.time.updated)
        ? {
            updatedAt: target.time.updated,
            inbox: JSON.stringify(
              inbox.map((entry) => ({
                id: entry.id,
                type: entry.type,
                delivery: "delivery" in entry ? entry.delivery : null,
              })),
            ),
          }
        : undefined
      if (
        !cursor &&
        known &&
        observation &&
        known.updatedAt === observation.updatedAt &&
        known.inbox === observation.inbox
      )
        return {
          inbox: [],
          messages: [],
          nextCursor: null,
          observation,
          unchanged: true,
          archived: target.time.archived !== undefined,
        }
      const page = await runNative(client, () =>
        client.message.list({
          sessionID,
          limit: 100,
          ...hostPage("asc", cursor),
        }),
      )
      return {
        inbox: inbox
          .filter((entry) => entry.type === "user" || entry.type === "synthetic")
          .map((entry) => ({
            id: entry.id,
            type: entry.type,
            ...("payload" in entry && entry.payload.metadata
              ? { metadata: entry.payload.metadata }
              : {}),
            ...("delivery" in entry ? { delivery: entry.delivery } : {}),
          })),
        messages: page.data.map((entry) => {
          const result = architectSourceResult(entry)
          return {
            id: entry.id,
            type: entry.type,
            ...(entry.metadata ? { metadata: entry.metadata } : {}),
            ...(result ? { result } : {}),
          }
        }),
        nextCursor: page.cursor.next ?? null,
        ...(observation ? { observation } : {}),
        archived: target.time.archived !== undefined,
      }
    },
    async architectSourceMessage(sessionID, messageID) {
      const client = await connectedClient()
      await runNative(client, () => assertArchitectTarget(ctx, client, sessionID))
      const message = await runNative(client, () =>
        client.session.message.get({ sessionID, messageID: SessionMessage.ID.make(messageID) }),
      )
      if (message.id !== messageID)
        throw new Error("Native source message read returned a different message ID")
      const privacy = privacyStats()
      if (message.type === "user" || message.type === "synthetic") {
        if (message.type === "user")
          privacy.omittedAttachments +=
            (message.files?.length ?? 0) +
            (message.agents?.length ?? 0) +
            (message.skills?.length ?? 0)
        return {
          id: message.id,
          type: message.type,
          text: safeText(message.text, privacy, 4_000),
          privacy,
        }
      }
      if (message.type !== "assistant")
        throw new Error("Selected source message is not a user, synthetic or assistant message")
      const text: string[] = []
      for (const part of message.content) {
        if (part.type === "text") text.push(part.text)
        else if (part.type === "reasoning") privacy.omittedReasoning++
        else privacy.omittedUnsupportedParts++
      }
      return {
        id: message.id,
        type: "assistant",
        text: safeText(text.join("\n"), privacy, 4_000),
        privacy,
      }
    },
    async cancelOutcome(input) {
      if (
        input.ownership.lazersSessionID !== input.sessionID ||
        input.ownership.lazersMessageID !== input.inboxID ||
        !sameProject(input.ownership.lazersProjectID, ctx.location.project.id) ||
        input.ownership.lazersProjectDirectory !== repository.projectDirectory
      )
        throw new Error("Refusing to cancel an outcome with mismatched durable ownership")
      const client = await connectedClient()
      await runNative(client, () => assertArchitectTarget(ctx, client, input.sessionID))
      const entry = (
        await runNative(client, () => client.session.inbox.list({ sessionID: input.sessionID }))
      )
        .map(inboxEntry)
        .find((candidate) => candidate.id === input.inboxID)
      if (!entry || !isOwnedQueuedOutcome(entry, input.ownership))
        throw new Error("Owned outcome is no longer queued; cancellation was not confirmed")
      await runNative(client, () =>
        client.session.inbox.cancel({ sessionID: input.sessionID, inboxID: input.inboxID }),
      )
    },
    async create(input) {
      // Preserve the admitted native ref verbatim. Catalog metadata is advisory;
      // session.create decides whether OpenCode can use this provider/model/variant.
      await createNativeRunnerSession(ctx, {
        ...input,
        metadata: { lazersAttemptID: input.attemptID },
      })
    },
    async createIntegrationReview(input) {
      await createNativeRunnerSession(ctx, {
        ...input,
        agent: "auditor",
        metadata: { lazersIntegrationReviewID: input.reviewID },
      })
    },
    async createArchitect(input) {
      // The runtime chose this model (the configured Architect route, else the carried one) and
      // checks the created session against it, so it is created exactly as given.
      const chosen = input.model
      const model = chosen
        ? {
            id: Model.ID.make(chosen.id),
            providerID: Provider.ID.make(chosen.providerID),
            ...(chosen.variant ? { variant: Model.VariantID.make(chosen.variant) } : {}),
          }
        : undefined
      await Effect.runPromise(
        ctx.session.create({
          id: Session.ID.make(input.id),
          ...(input.parentID
            ? { parentID: Session.ID.make(input.parentID) }
            : { location: { directory: AbsolutePath.make(input.directory) } }),
          agent: Agent.ID.make("architect"),
          ...(model ? { model } : {}),
          title: input.title,
          metadata: {
            lazersContinuation: true,
            lazersPlanID: input.planID,
            ...(input.planIDs ? { lazersPlanIDs: input.planIDs } : {}),
            ...(input.streamTaskIDs ? { lazersStreamTaskIDs: input.streamTaskIDs.join(",") } : {}),
            ...(input.streamDependentTaskIDs
              ? { lazersStreamDependentTaskIDs: input.streamDependentTaskIDs.join(",") }
              : {}),
            lazersSourceSessionID: input.sourceSessionID,
          },
        }),
      )
      // A renewed Architect starts with the map like any other Architect session.
      await ensureArchitectMap(ctx.session, repository, input.id).catch(() => false)
      await ensureArchitectProfileGuidance(ctx.session, repository, input.id).catch(() => false)
    },
    async updateSession(input) {
      const client = await connectedClient()
      await runNative(client, () => assertArchitectTarget(ctx, client, input.sessionID))
      let updateError: unknown
      try {
        await client.session.update({ sessionID: input.sessionID, archived: input.archived })
      } catch (error) {
        updateError = error
      }
      let readback: Awaited<ReturnType<typeof client.session.get>>
      try {
        readback = await runNative(client, () => client.session.get({ sessionID: input.sessionID }))
      } catch (error) {
        throw new Error(
          `Native Architect archival readback is unavailable${updateError ? ` after update error: ${String(updateError)}` : ""}: ${String(error)}`,
          { cause: error },
        )
      }
      if ((readback.time.archived !== undefined) !== input.archived)
        throw new Error(
          `Native Architect archival did not match public session readback${updateError ? ` after update error: ${String(updateError)}` : ""}`,
        )
      if (updateError && input.archived)
        throw new Error(
          `Native Architect archive response was uncertain but archived state was confirmed by public readback: ${String(updateError)}`,
          { cause: updateError },
        )
    },
    async prepareWorkerAgent(input) {
      const policy = recordedWorkerPolicy(input.attemptID, input.sessionID)
      const agent = policy && attemptWorkerAgent(policy)
      if (!agent)
        throw new Error("Native worker definition check requires the exact assigned agent")
      const matches = (session: NativeSessionInfo) =>
        promptMatchesAttempt(session, input, ctx.location.project.id, policy)
      if (input.moveIfNeeded) {
        const inventory = async () => {
          const client = await connectedClient()
          return runNative(client, () => workerPlacementInventory(client, input.sessionID))
        }
        if ((await prepareWorkerPlacement(ctx, inventory, input, matches)) === "pending")
          return "pending"
      } else {
        await placeNativeSession(ctx, {
          sessionID: input.sessionID,
          directory: input.directory,
          matches,
          identityError:
            "Worker definition check target is not the exact assigned session and route",
          locationError: "Worker definition check target is not in its assigned worktree",
          unmovableError: "Retained worker is not in its assigned worktree; refusing to move it",
        })
      }
      if (isWorkerAgent(agent)) return
      await prepareNativeWorkerDefinition(ctx, repository, workerAgentSetup, input, agent)
    },
    prompt(input) {
      return dispatchTaskInput(input)
    },
    promptIntegrationReview(input) {
      return dispatchTaskInput(input)
    },
    async notify(input, beforeSubmit) {
      if (
        input.metadata &&
        (!sameProject(input.metadata.lazersProjectID, ctx.location.project.id) ||
          input.metadata.lazersProjectDirectory !== repository.projectDirectory ||
          input.metadata.lazersSessionID !== input.sessionID ||
          input.metadata.lazersMessageID !== input.id)
      )
        throw new Error("Native outcome notification has mismatched durable ownership")
      const client = await connectedClient()
      await runNative(client, () => assertArchitectTarget(ctx, client, input.sessionID))
      beforeSubmit?.()
      await runNative(client, () =>
        client.session.synthetic({
          sessionID: Session.ID.make(input.sessionID),
          id: SessionMessage.ID.make(input.id),
          text: input.text,
          ...(input.metadata ? { metadata: input.metadata } : {}),
          resume: input.resume,
          delivery: "queue",
          description: "LAZERS task outcome",
        }),
      )
    },
    async cancelStrandedInput(input) {
      await assertOwnedWorker(input, "Stranded input target is not the owned worker attempt")
      const client = await connectedClient()
      const worker = await observeWorker(client, input.sessionID, input.directory)
      if (worker.active || worker.runningShells > 0 || worker.pendingJobs > 0)
        throw new Error("Worker is running; its inbox is not stranded")
      const cancelled: string[] = []
      for (const entry of await runNative(client, () =>
        client.session.inbox.list({ sessionID: input.sessionID }),
      )) {
        await runNative(client, () =>
          client.session.inbox.cancel({ sessionID: input.sessionID, inboxID: entry.id }),
        )
        cancelled.push(entry.id)
      }
      return cancelled
    },
    async steerWorker(input) {
      const sessionID = await assertOwnedWorker(
        input,
        `${input.description}: target is not the owned worker attempt`,
      )
      const client = await connectedClient()
      input.confirm?.()
      await runNative(client, () =>
        client.session.synthetic({
          sessionID,
          id: SessionMessage.ID.make(input.id),
          text: input.text,
          metadata: { ...input.metadata, lazersAttemptID: input.attemptID },
          resume: false,
          delivery: "steer",
          description: input.description,
        }),
      )
    },
    async steeredMessage(sessionID, messageID) {
      // One lookup first: a message still in the inbox is not worth reading the transcript for.
      if (!(await host.message(sessionID, messageID))) return undefined
      const seen = await firstCompletedStepAfter(messages, sessionID, messageID)
      return seen ? { seen } : {}
    },
    async updateInstruction(input) {
      const sessionID = Session.ID.make(input.sessionID)
      const session = await Effect.runPromise(ctx.session.get({ sessionID }))
      const attemptPolicy = recordedWorkerPolicy(input.attemptID, input.sessionID)
      if (!instructionMatchesAttempt(session, input, ctx.location.project.id, attemptPolicy))
        throw new Error("Scope instruction target is not the owned worker attempt")
      await deliverScopeEntry(ctx.session, repository, input)
    },
    async interrupt(id) {
      await Effect.runPromise(ctx.session.interrupt({ sessionID: Session.ID.make(id) }))
    },
    async cancelWorkerShellJobs(input) {
      const sessionID = await assertOwnedWorker(
        input,
        "Shell cancellation target is not the owned worker attempt",
        true,
      )
      await host.connected(async (client) => {
        const jobs = await client.experimental.job.list({
          sessionID,
          kind: "shell",
          status: "running",
        })
        for (const job of jobs) {
          if (job.sessionID === sessionID && job.kind === "shell" && job.status === "running") {
            if (!input.confirm()) return
            await client.experimental.job.cancel({ id: job.id })
          }
        }
      })
    },
  }
  return host
}

import { randomUUID } from "node:crypto"
import type { CurrentPriceApplicability } from "./current-price-index.ts"
import type { ModelDecisionContext, ModelDecisionReadInput } from "./decision-contract.ts"
import {
  assembleSnapshot,
  buildSessionData,
  classifyTasks,
  contextFor,
  fingerprint,
  partsOf,
  prepareDecisionCapture,
  priceStateIdentity,
  taskSessions,
  type DecisionViewParts,
  type ModelDecisionPriceState,
} from "./decision-read.ts"
import type {
  ObservationLedgerDecisionCapture,
  ObservationLedgerDecisionRead,
  ObservationLedgerDecisionTask,
} from "./observation-ledger-read.ts"
import { projectTaskValuation } from "./valuation.ts"

type PoolInput = {
  request: ModelDecisionReadInput
  projects: readonly string[]
  readCapture(project: string): ObservationLedgerDecisionRead
  readPrice(
    project: string,
    routes: CurrentPriceApplicability[],
  ): Promise<ModelDecisionPriceState | undefined>
  /** No group-level quote is assigned a contributor's policy. */
  unpriced: ModelDecisionPriceState
  signal?: AbortSignal
}
type ProjectPricing = NonNullable<ModelDecisionContext["projectPricing"]>[number]
type Sessions = ReturnType<typeof buildSessionData>
type PooledCapture = {
  baseTasks: ObservationLedgerDecisionTask[]
  selectedTasks: ObservationLedgerDecisionTask[]
  sources: ObservationLedgerDecisionCapture["sources"]
  sessions: Sessions
  projectPricing: ProjectPricing[]
  revisions: unknown[]
  capturedCount: number
  incomplete: boolean
}

async function valueCheckout(input: PoolInput, projectDirectory: string) {
  input.signal?.throwIfAborted()
  const capture = input.readCapture(projectDirectory)
  const missing: ProjectPricing = {
    projectDirectory,
    policy: null,
    index: null,
    freshness: "unknown",
    observations: "unavailable",
  }
  if (capture.status !== "captured")
    return {
      pricing: missing,
      revision: [projectDirectory, capture.status, capture.sourceRevision, capture.reason],
    }

  const { baseTasks, selectedTasks, routes, valuationRequest } = prepareDecisionCapture(
    capture,
    input.request,
  )
  const price = await input.readPrice(projectDirectory, routes)
  input.signal?.throwIfAborted()
  const pricing: ProjectPricing = {
    ...missing,
    policy: price?.settings.policy ?? null,
    index: price?.index ?? null,
    freshness: price?.freshness ?? "unknown",
    observations: "captured",
  }
  const valuation = projectTaskValuation({
    ...valuationRequest,
    currentIndex: (price ?? input.unpriced).index,
  })
  return {
    pricing,
    revision: [
      projectDirectory,
      capture.sourceRevision,
      capture.sourceFingerprint,
      price ? priceStateIdentity(price) : null,
    ],
    observation: {
      baseTasks,
      selectedTasks: selectedTasks.map((task) => ({ ...task, projectDirectory })),
      sources: capture.sources,
      incomplete: capture.notes.length > 0,
      sessions: buildSessionData(capture, valuation, selectedTasks),
    },
  }
}

function mergeSessions(sessions: Sessions, checkout: Sessions) {
  for (const [id, session] of checkout) {
    const previous = sessions.get(id)
    if (!previous) {
      sessions.set(id, session)
      continue
    }
    // One native session cannot be sold twice or attributed to two checkouts.
    const sameRoute = previous.routeKey === session.routeKey
    sessions.set(id, {
      ...previous,
      attemptIDs: [...new Set([...previous.attemptIDs, ...session.attemptIDs])],
      attempts: [...previous.attempts, ...session.attempts],
      attemptsByTask: new Map([...previous.attemptsByTask, ...session.attemptsByTask]),
      taskIDs: [...new Set([...previous.taskIDs, ...session.taskIDs])],
      selectedTaskIDs: [...new Set([...previous.selectedTaskIDs, ...session.selectedTaskIDs])],
      route: sameRoute ? previous.route : null,
      routeKey: sameRoute ? previous.routeKey : null,
      routeStatus: sameRoute ? previous.routeStatus : "unavailable",
      tokens: null,
      tokensComplete: false,
      marketUSD: null,
      marketComplete: false,
      nativeUSD: null,
      nativeComplete: false,
      nativeUnmetered: previous.nativeUnmetered && session.nativeUnmetered,
      shared: true,
    })
  }
}

async function capturePool(input: PoolInput): Promise<PooledCapture> {
  const pool: PooledCapture = {
    baseTasks: [],
    selectedTasks: [],
    sources: [],
    sessions: new Map(),
    projectPricing: [],
    revisions: [],
    capturedCount: 0,
    incomplete: false,
  }
  for (const project of input.projects) {
    const { pricing, revision, observation } = await valueCheckout(input, project)
    pool.projectPricing.push(pricing)
    pool.revisions.push(revision)
    pool.incomplete ||= !observation || observation.incomplete
    if (!observation) continue
    pool.capturedCount++
    for (const task of observation.baseTasks) pool.baseTasks.push(task)
    for (const task of observation.selectedTasks) pool.selectedTasks.push(task)
    pool.sources.push(...observation.sources)
    mergeSessions(pool.sessions, observation.sessions)
  }
  return pool
}

function poolAvailability(
  pool: PooledCapture,
  classification: ModelDecisionContext["classification"],
) {
  if (!pool.capturedCount) return "backend-not-ready"
  if (pool.incomplete || classification.status !== "complete") return "partial"
  if (
    pool.selectedTasks.some(
      (task) =>
        task.acceptance.accepted &&
        task.acceptance.evidence.some((evidence) => !evidence.attemptID),
    ) ||
    [...pool.sessions.values()].some((session) => !session.routeKey || !session.marketComplete)
  )
    return "partial"
  return "ready"
}

function poolFreshness(pricing: ProjectPricing[]) {
  if (pricing.some((project) => project.freshness === "stale")) return "stale"
  return pricing.length && pricing.every((project) => project.freshness === "current")
    ? "current"
    : "unknown"
}

/** Price each checkout's raw observations before assembling one cohort per exact route. */
export async function pooledDecisionViewParts(input: PoolInput): Promise<DecisionViewParts> {
  const pool = await capturePool(input)
  input.signal?.throwIfAborted()
  const { request, unpriced, signal } = input
  const { baseTasks, selectedTasks, sessions, projectPricing } = pool
  const { classification } = classifyTasks(baseTasks, selectedTasks, pool)
  const context = contextFor({
    projectDirectory: request.scope.projectDirectory,
    filters: request.filters,
    snapshotID: `models-decision-v2:${randomUUID()}`,
    producedAt: new Date().toISOString(),
    classification,
    availability: poolAvailability(pool, classification),
    freshness: poolFreshness(projectPricing),
    unavailableReason: pool.capturedCount
      ? null
      : "No registered checkout has recorded decision observations.",
    priceState: unpriced,
  })
  context.projectPricing = projectPricing
  return partsOf(
    assembleSnapshot({
      context,
      baseCaptureRevision: null,
      routes: [],
      priceIdentity: fingerprint(pool.revisions),
      inputFingerprint: fingerprint({ projects: input.projects, filters: request.filters }),
      bySession: sessions,
      sessionsByTask: taskSessions(selectedTasks, sessions),
      selectedTaskByID: new Map(selectedTasks.map((task) => [task.taskID, task])),
      selectedTasks,
      priceState: unpriced,
      signal,
    }),
  )
}

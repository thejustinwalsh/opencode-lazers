import { managedCacheObservation } from "./dispatch-cache.ts"
import { taskSessionTitle } from "./session-title.ts"
import { agentRouteReader, architectSessionModel } from "../models/agent-route-apply.ts"
import {
  architectContextTokens,
  routeArchitect,
  sessionCacheExpiresAt,
  type ArchitectRoute,
} from "./architect-routing.ts"
import type { HostSession } from "./host.ts"
import { ModelPolicy } from "./schema.ts"
import type { PlanRow } from "./store.ts"
import type { ArchitectRoutingOptions } from "./architect-routing.ts"
import type { RuntimeCore } from "./runtime-core.ts"
import { existsSync } from "node:fs"
import { sessionID } from "./runtime-helpers.ts"
import type { RuntimeJournal } from "./runtime-journal.ts"

type ContinuationIdentity = { directory: string; parent_id: string | null }

function architectInProject(session: HostSession, projectID: string): boolean {
  return session.agent === "architect" && session.projectID === projectID
}

function continuationLocationMatches(
  session: HostSession,
  continuation: ContinuationIdentity,
): boolean {
  return (
    session.directory === continuation.directory &&
    session.parentID === (continuation.parent_id ?? undefined)
  )
}

function continuationMetadataMatches(session: HostSession, planID: string): boolean {
  const metadata = session.metadata
  const listedPlans = metadata?.lazersPlanIDs
  return (
    metadata?.lazersContinuation === true &&
    (metadata.lazersPlanID === planID ||
      (Array.isArray(listedPlans) && listedPlans.includes(planID)))
  )
}

function continuationSessionMatches(
  session: HostSession | null | undefined,
  continuation: ContinuationIdentity | null,
  projectID: string,
  planID: string,
): boolean {
  return Boolean(
    session &&
    continuation &&
    architectInProject(session, projectID) &&
    continuationLocationMatches(session, continuation) &&
    continuationMetadataMatches(session, planID),
  )
}

/** What the ownership module reads from the coordinator. */
export type ArchitectOwnershipDeps = {
  architectRouting: ArchitectRoutingOptions
  journal: { outcome: RuntimeJournal["outcome"] }
}

/**
 * Who the plan's Architect session is: validity, owner adoption and wake-up, the session route
 * and model, and session titles. Moved out of `TaskRuntime` without rewriting; the private
 * aliases below keep the member bodies identical to what they were.
 */
export class ArchitectOwnership {
  private readonly architectRouting: ArchitectRoutingOptions
  private readonly outcome: RuntimeJournal["outcome"]

  constructor(
    private readonly core: RuntimeCore,
    deps: ArchitectOwnershipDeps,
  ) {
    this.architectRouting = deps.architectRouting
    this.outcome = (...args) => deps.journal.outcome(...args)
  }

  private get store() {
    return this.core.store
  }

  private get host() {
    return this.core.host
  }

  private get projectID() {
    return this.core.projectID
  }

  private get directory() {
    return this.core.directory
  }

  private get now() {
    return this.core.now
  }

  validArchitect(session: HostSession | null | undefined): session is HostSession {
    return Boolean(
      session &&
      !session.archived &&
      session.agent === "architect" &&
      session.projectID === this.projectID,
    )
  }
  async ensureArchitectOwner(
    plan: PlanRow,
    previous: HostSession | null | undefined,
    adopt = true,
  ): Promise<HostSession> {
    const current = await this.host.session(plan.owner)
    if (!current || current.archived) this.store.forgetDispatchSession(plan.owner)
    if (this.validArchitect(current)) return current
    // A user-set pause: never create, resume or fork an Architect session.
    if (this.store.architectContactPaused()) throw new Error("Architect contact is paused")
    // An owner only needs a place to run. The branch and head of the plan home are checked where
    // work uses them, so a moved or removed home never strands the plan.
    const home = this.core.planWorkspaceDirectory(plan.body)
    const directory = existsSync(home) ? home : this.directory

    let continuation = this.store.continuation(plan.id)
    let priorContinuation: HostSession | null = null
    if (continuation) {
      priorContinuation = await this.host.session(continuation.session_id)
      if (
        this.validArchitect(priorContinuation) &&
        this.matchesContinuation(priorContinuation, plan.id)
      ) {
        if (adopt) this.adoptArchitectOwner(plan, priorContinuation.id)
        return priorContinuation
      }
    }

    let next:
      | { session_id: string; parent_id: string | null; directory: string; model: string | null }
      | undefined
    // Only an unadopted creation intent may retry its reserved native ID. An adopted
    // continuation that disappeared gets a new ID, isolating its cache and pending inputs.
    if (
      !continuation ||
      priorContinuation ||
      continuation.session_id === plan.owner ||
      !existsSync(continuation.directory)
    ) {
      const source = previous?.projectID === this.projectID ? previous : current
      const model = source?.projectID === this.projectID ? source.model : undefined
      next = {
        session_id: sessionID(),
        parent_id: null,
        directory,
        model: model ? JSON.stringify(model) : (continuation?.model ?? null),
      }
      continuation = continuation
        ? this.store.replaceContinuation(plan.id, continuation.session_id, next)
        : this.store.ensureContinuation(plan.id, next)
    }

    // A concurrent scheduler may already have selected a different stable ID.
    if (next && continuation.session_id !== next.session_id && continuation.generation > 1) {
      const adopted = await this.host.session(continuation.session_id)
      if (this.validArchitect(adopted) && this.matchesContinuation(adopted, plan.id)) {
        if (adopt) this.adoptArchitectOwner(plan, adopted.id)
        return adopted
      }
    }

    let session = await this.host.session(continuation.session_id)
    if (session && !this.matchesContinuation(session, plan.id))
      throw new Error("Native Architect continuation ID belongs to another session")
    if (!session) {
      try {
        await this.host.createArchitect({
          id: continuation.session_id,
          ...(continuation.parent_id ? { parentID: continuation.parent_id } : {}),
          directory: continuation.directory,
          ...(() => {
            const model = this.architectSessionModel(
              continuation.model ? JSON.parse(continuation.model) : undefined,
            )
            return model ? { model } : {}
          })(),
          title: this.sessionTitle("architect", plan.id),
          planID: plan.id,
          sourceSessionID: plan.owner,
        })
      } catch (error) {
        const recovered = await this.host.session(continuation.session_id)
        if (!this.matchesContinuation(recovered, plan.id)) throw error
        session = recovered
      }
      session ??= await this.host.session(continuation.session_id)
    }
    if (!this.validArchitect(session) || !this.matchesContinuation(session, plan.id))
      throw new Error("Native Architect continuation is unavailable or foreign")
    this.store.record(plan.id, null, "ARCHITECT_CONTINUATION_READY", {
      sessionID: session.id,
      parentID: continuation.parent_id,
      generation: continuation.generation,
    })
    if (adopt) this.adoptArchitectOwner(plan, session.id)
    return session
  }
  adoptArchitectOwner(plan: PlanRow, sessionID: string) {
    return this.store.atomic(() => {
      const current = this.store.plan(plan.id)
      if (!current) return false
      if (current.owner === sessionID) {
        this.wakeRecoveredArchitect(plan.id)
        return true
      }
      if (!this.store.adoptPlanOwner(plan.id, current.owner, sessionID)) return false
      // Persist the replacement's wake with ownership so a restart cannot split them.
      this.wakeRecoveredArchitect(plan.id)
      return true
    })
  }
  wakeRecoveredArchitect(planID: string) {
    const plan = this.store.plan(planID)!
    if (!["blocked", "accepted", "cleanup-blocked"].includes(plan.state)) return
    const pending = this.store.atomic((db) =>
      db
        .query<{ id: string }, [string]>(
          "SELECT id FROM runner_outbox WHERE plan_id=? AND state='pending' LIMIT 1",
        )
        .get(planID),
    )
    // A consumed notice does not mean its unresolved plan was repaired.
    if (!pending) this.outcome(planID, { status: plan.state, reason: plan.reason }, true)
  }
  matchesContinuation(session: HostSession | null | undefined, planID: string) {
    return continuationSessionMatches(
      session,
      this.store.continuation(planID),
      this.projectID,
      planID,
    )
  }
  sessionTitle(role: string, planID: string, taskIDs?: readonly string[]): string {
    return taskSessionTitle(this.store, role, planID, taskIDs)
  }
  private withDispatchCache(session: HostSession) {
    const observation =
      session.model && managedCacheObservation(this.store, session.id, session.model)
    return observation &&
      session.createdAt !== undefined &&
      observation.started_at >= session.createdAt
      ? {
          ...session,
          dispatchCache: { expiresAt: observation.expires_at, ttlMs: observation.ttl_ms },
        }
      : session
  }
  /** Classify the existing Architect binding and its observed cache deadline. */
  architectRoute(session: HostSession | null | undefined): ArchitectRoute {
    return routeArchitect(
      this.validArchitect(session) ? this.withDispatchCache(session) : null,
      this.now(),
      this.architectRouting,
    )
  }
  /** Record the routing decision once per change, with its reason, before acting on it. */
  recordArchitectRoute(
    plan: PlanRow,
    route: ArchitectRoute,
    session: HostSession | null | undefined,
  ) {
    if (session) session = this.withDispatchCache(session)
    const cacheExpiresAt = session
      ? sessionCacheExpiresAt(session, this.architectRouting.architectCacheWindowMs)
      : undefined
    const previous = this.store.latestTransition<{
      sessionID: string | null
      reason: string
      cacheExpiresAt?: number
    }>(plan.id, null, "ARCHITECT_ROUTED")
    if (
      previous?.sessionID === route.sessionID &&
      previous.reason === route.reason &&
      previous.cacheExpiresAt === cacheExpiresAt
    )
      return
    this.store.record(plan.id, null, "ARCHITECT_ROUTED", {
      action: route.action,
      reason: route.reason,
      sessionID: route.sessionID,
      owner: plan.owner,
      contextTokens: session ? architectContextTokens(session) : null,
      cacheWindowMs: session?.dispatchCache?.ttlMs ?? this.architectRouting.architectCacheWindowMs,
      cacheExpiresAt,
      ...(session?.providerFailure ? { providerFailure: session.providerFailure } : {}),
    })
  }
  /**
   * The one model decision for an Architect session LAZERS creates. A renewal records it and the
   * host creates exactly it, so the successor check compares the session with what was asked for.
   */
  architectSessionModel(carried: ModelPolicy | undefined) {
    return architectSessionModel(agentRouteReader(this.store.repository)("architect"), carried)
  }
  architectWaitingForHuman(session: HostSession) {
    return (session.pendingForms ?? 0) > 0 || (session.pendingPermissions ?? 0) > 0
  }
}

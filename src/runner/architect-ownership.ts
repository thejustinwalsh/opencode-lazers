import { sessionTitle } from "./session-title.ts"
import { agentRouteReader, architectSessionModel } from "../models/agent-route-apply.ts"
import { architectContextTokens, routeArchitect, type ArchitectRoute } from "./architect-routing.ts"
import type { HostSession } from "./host.ts"
import { ModelPolicy } from "./schema.ts"
import type { PlanRow } from "./store.ts"
import type { ArchitectRoutingOptions } from "./architect-routing.ts"
import type { RuntimeCore } from "./runtime-core.ts"
import { capturePlanWorkspace } from "./plan-workspace/binding.ts"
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
    if (this.validArchitect(current)) return this.validateCurrentOwnerWorkspace(plan, current)
    // A user-set pause: never create, resume or fork an Architect session.
    if (this.store.architectContactPaused()) throw new Error("Architect contact is paused")
    const home = await this.core.observePlanWorkspace(plan.body, plan.id)

    let continuation = this.planContinuation(plan.id, home.directory)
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
    if (!continuation || priorContinuation) {
      const source = previous?.projectID === this.projectID ? previous : current
      const model = source?.projectID === this.projectID ? source.model : undefined
      next = {
        session_id: sessionID(),
        parent_id: null,
        directory: home.directory,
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
          title: this.sessionTitle(`continue ${plan.id.slice(0, 8)}`),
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
  private async validateCurrentOwnerWorkspace(
    plan: PlanRow,
    session: HostSession,
  ): Promise<HostSession> {
    await this.core.observePlanWorkspace(plan.body, plan.id)
    // The owner may issue controls from another same-repository checkout.
    // Validate its authority, but keep execution and Git proofs plan-bound.
    await capturePlanWorkspace(session, this.projectID, this.directory)
    return session
  }
  private planContinuation(planID: string, homeDirectory: string) {
    const continuation = this.store.continuation(planID)
    if (continuation && continuation.directory !== homeDirectory)
      throw new Error(
        "The saved Architect continuation belongs to a different workspace than the plan home; preserve it and reconcile the binding.",
      )
    return continuation
  }
  adoptArchitectOwner(plan: PlanRow, sessionID: string) {
    this.store.atomic(() => {
      if (!this.store.adoptPlanOwner(plan.id, plan.owner, sessionID)) return
      // Persist the replacement's wake with ownership so a restart cannot split them.
      this.wakeRecoveredArchitect(plan.id)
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
  /** `<CODE> · <text>`; `LAZERS` stands in until the project has a code. */
  sessionTitle(text: string): string {
    return sessionTitle(this.store.repository.projectCode() ?? "LAZERS", text)
  }
  /** The single routing decision: reuse a warm or small Architect, otherwise create a fresh one. */
  architectRoute(session: HostSession | null | undefined): ArchitectRoute {
    return routeArchitect(
      this.validArchitect(session) ? session : null,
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
    const previous = this.store.latestTransition<{ sessionID: string | null; reason: string }>(
      plan.id,
      null,
      "ARCHITECT_ROUTED",
    )
    if (previous?.sessionID === route.sessionID && previous.reason === route.reason) return
    this.store.record(plan.id, null, "ARCHITECT_ROUTED", {
      action: route.action,
      reason: route.reason,
      sessionID: route.sessionID,
      owner: plan.owner,
      contextTokens: session ? architectContextTokens(session) : null,
      cacheWindowMs: this.architectRouting.architectCacheWindowMs,
      reuseMaxContextTokens: this.architectRouting.architectReuseMaxContextTokens,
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

import { createHash, randomUUID } from "node:crypto"
import type { ProjectIndex } from "../context/index.ts"
import { currentRepoMapSource } from "../context/repo-map-store.ts"
import type { PackageInventory } from "./inventory.ts"
import type { DelegatedAgentCapacity } from "../runner/delegated-agent-capacity.ts"
import type { ModelPolicy } from "../runner/schema.ts"
import type { TaskRepository } from "../storage.ts"
import { candidatePayload, parseBuilderResult, type ParsedBuilderResult } from "./candidate.ts"
import { scanPackageUsage } from "./inventory.ts"
import type { GambitHost, GambitReply, GambitSessionObservation } from "./host.ts"
import { GambitStore } from "./store.ts"
import { deliveryPolicy, setDeliveryPolicy } from "./delivery/records.ts"
import type { GambitRun, GambitRunPurpose, GambitRunState, GambitReviewInterval } from "./store.ts"
import { reconcileEvaluation, reviewDataKey } from "./evaluation/collect.ts"
import {
  claimWeeklyReview,
  lastReviewKey,
  reviewInput,
  savedReviewInput,
  saveReviewInput,
  weeklyReviewDue,
} from "./evaluation/maintenance.ts"
import { recordRegression } from "./evaluation/regression.ts"
import { builderEffectRejected } from "./failure.ts"
import { gambitBuilderPrompt } from "./builder-prompt.ts"
import type { ManagedUsageIndexReader } from "../models/managed-usage-valuation.ts"
import type { Database } from "bun:sqlite"
import type { CompletionInvocation } from "../runner/completion-replay.ts"
import type { CompletionJevJudge } from "../runner/completion-jev.ts"
import {
  openRoleCompletion,
  readRoleCompletion,
  rebindRoleCompletion,
  submitRoleCompletion,
} from "../runner/role-completion.ts"

const WEEK_MS = 7 * 24 * 60 * 60 * 1000
const sessionID = () => `ses_${randomUUID()}`
const messageID = () => `msg_${randomUUID().replaceAll("-", "")}`

export type GambitOperation = { ok: true; runID: string | null } | { ok: false; message: string }

export type GambitServiceDeps = {
  repository: TaskRepository
  store?: GambitStore
  capacity: Pick<
    DelegatedAgentCapacity,
    | "ensureNativeQueued"
    | "tryAdmitNative"
    | "bindNativeChild"
    | "nativeExecution"
    | "releaseNativeRequest"
  >
  host: GambitHost
  projectID: string
  projectKey: Promise<string>
  projectDirectory: string
  indexFor(directory: string): ProjectIndex
  configuredRoute(): Promise<ModelPolicy | null>
  wake(): void
  now?: () => number
  readEconomicPrices?: ManagedUsageIndexReader
  /** Frozen into the native completion assignment at admission. */
  completionFailureLimit?: number
}

type Parent = Extract<GambitSessionObservation, { found: true }>
type GambitOutcome = "succeeded" | "failed" | "interrupted" | "session-missing"
type SavedBuilderResults = {
  validJson: boolean
  invalid: string[]
  selections: number
  candidates: number
}
type RoleCompletionRoute = NonNullable<ReturnType<typeof readRoleCompletion>>

const safeError = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 1000)

function routeIsExact(route: ModelPolicy | null): route is ModelPolicy {
  return route !== null && Boolean(route.providerID && route.id)
}

function packageCount(inventory: Awaited<ReturnType<typeof scanPackageUsage>>) {
  return inventory.packages.filter((entry) => entry.versionStatus === "resolved").length
}

function isParsedBuilderResult(value: unknown): value is ParsedBuilderResult {
  if (!value || typeof value !== "object") return false
  const result = value as Partial<ParsedBuilderResult>
  return (
    typeof result.validJson === "boolean" &&
    Array.isArray(result.invalid) &&
    Array.isArray(result.selections) &&
    Array.isArray(result.candidates)
  )
}

export class GambitService {
  readonly store: GambitStore
  private tickPromise: Promise<void> | undefined
  private disposed = false
  private readonly lifetime = new AbortController()

  constructor(private readonly deps: GambitServiceDeps) {
    this.store = deps.store ?? new GambitStore(deps.repository)
  }

  private now() {
    return (this.deps.now ?? Date.now)()
  }

  private projectKey() {
    return this.deps.projectKey
  }

  private async openCompletion(run: GambitRun) {
    if (!run.completionEnabled) return
    this.deps.repository.atomic((db) =>
      openRoleCompletion(db, {
        operationID: run.id,
        sessionID: run.sessionID,
        inputID: run.messageID,
        role: "gambitBuilder",
        failureLimit: this.deps.completionFailureLimit,
      }),
    )
  }

  private completionRoute(run: GambitRun) {
    if (!run.completionEnabled) return undefined
    return this.deps.repository.read((db) => readRoleCompletion(db, run.id))
  }

  private validateCompletionWork(run: GambitRun, work: unknown) {
    const inventory = this.store.inventory(run.inventoryID)
    if (!inventory) return { error: "The Gambit inventory is unavailable." }
    const text = typeof work === "string" ? work : JSON.stringify(work)
    if (!text) return { error: "Builder completion payload is empty" }
    const parsed = parseBuilderResult(text, inventory.inventory)
    if (!parsed.validJson || parsed.invalid.length)
      return { error: parsed.invalid.join("; ") || "Builder payload is invalid" }
    return { data: parsed }
  }

  /** Native tool registration delegates here so the chart remains runtime-owned. */
  async submitCompletion(input: {
    key: CompletionInvocation
    sessionID: string
    submission: { work?: unknown; selfEvaluation?: unknown }
    judge: CompletionJevJudge
    currentInput?: () => Promise<string | undefined>
    signal?: AbortSignal
  }) {
    const run = this.store.run(input.key.operationID)
    if (!run || !run.completionEnabled) throw new Error("Gambit completion is not enabled")
    return submitRoleCompletion({
      repository: this.deps.repository,
      key: input.key,
      sessionID: input.sessionID,
      role: "gambitBuilder",
      submission: input.submission,
      validate: (work) => this.validateCompletionWork(run, work),
      judge: input.judge,
      currentInput: input.currentInput,
      active: (db: Database) => {
        const current = db
          .query<{ session_id: string; state: GambitRunState }, [string]>(
            "SELECT session_id,state FROM gambit_builder_runs WHERE id=?",
          )
          .get(run.id)
        return (
          current?.session_id === input.sessionID && ["creating", "running"].includes(current.state)
        )
      },
      signal: input.signal,
    })
  }

  private async parent(sessionID: string): Promise<Parent | undefined> {
    if (!(await this.deps.host.validateParent(sessionID, this.deps.projectID))) return undefined
    const observed = await this.deps.host.observe(sessionID)
    if (!observed.found || observed.agent !== "architect" || observed.archived) return undefined
    return observed
  }

  private async inventoryFor(parent: Parent, signal?: AbortSignal) {
    const startedAt = Date.now()
    const source = await currentRepoMapSource(
      this.deps.repository,
      parent.directory,
      this.deps.projectDirectory,
    )
    const index = this.deps.indexFor(parent.directory)
    const inventory = await scanPackageUsage({
      root: parent.directory,
      source: source.source,
      sourceOrigin: source.origin,
      signal,
      read: async (path, readSignal, maxBytes) => {
        const content = await index.readPackageFile(
          {
            sessionID: parent.id,
            agent: "architect",
            ...(readSignal ? { signal: readSignal } : {}),
          },
          path,
          maxBytes ?? 512 * 1024,
        )
        return content === undefined
          ? undefined
          : { content, hash: createHash("sha256").update(content).digest("hex") }
      },
    })
    return { ...inventory, executionSpan: { startedAt, endedAt: Date.now() } }
  }

  private createRun(
    parent: Parent,
    projectKey: string,
    inventoryID: string,
    purpose: GambitRunPurpose,
    route: ModelPolicy | null,
    inputHash: string,
    inventorySpan: { startedAt: number; endedAt: number } | null = { startedAt: 0, endedAt: 0 },
  ) {
    const inventory = this.store.inventory(inventoryID)!
    const input = reviewInput(this.deps.repository, projectKey, inventory.inventoryHash)
    return this.deps.repository.atomic(() => {
      const run = this.store.createRun({
        projectKey,
        inventoryID,
        purpose,
        parentSessionID: parent.id,
        sessionID: sessionID(),
        messageID: messageID(),
        route,
        inputHash:
          purpose === "review"
            ? gambitBuilderPrompt(inventory.inventory, JSON.stringify(input)).hash
            : inputHash,
        completionEnabled: this.deps.completionFailureLimit !== undefined,
        at: this.now(),
        inventorySpan,
      })
      saveReviewInput(this.deps.repository, run, input)
      return run
    })
  }

  private promptFor(run: GambitRun, inventory: PackageInventory) {
    const brief = gambitBuilderPrompt(
      inventory,
      run.purpose === "review" ? savedReviewInput(this.deps.repository, run.id) : undefined,
    )
    const delivery = run.completionEnabled
      ? "Call lz-complete-gambit-builder with your research result in work. The tool checks it and then requires a self-evaluation packet — selfEvaluation with worked, wentWrong, struggled and recommendations — sent with the work or in the next call when the tool asks. Follow feedback until the tool tells you to end this turn."
      : "Return the research result as one JSON object in your final message."
    return { ...brief, text: brief.text + "\n\n" + delivery }
  }

  private scheduleInitialization(parent: Parent, projectKey: string) {
    const at = this.now()
    this.store.setSettings(projectKey, {
      reviewInterval: "weekly",
      initializedAt: at,
      nextDueAt: at + WEEK_MS,
      parentSessionID: parent.id,
    })
  }

  async initialize(input: { sessionID: string; signal?: AbortSignal }): Promise<GambitOperation> {
    const parent = await this.parent(input.sessionID)
    if (!parent)
      return {
        ok: false,
        message: "Initialize from a live Architect session in this project.",
      }
    const projectKey = await this.projectKey()
    const open = this.store.openRun(projectKey)
    if (open) return { ok: true, runID: open.id }
    let inventory
    try {
      inventory = await this.inventoryFor(parent, input.signal)
    } catch (error) {
      input.signal?.throwIfAborted()
      return { ok: false, message: `Package inventory failed: ${safeError(error)}` }
    }
    const stored = this.store.saveInventory(projectKey, inventory)
    const prompt = gambitBuilderPrompt(inventory)
    const route = await this.deps.configuredRoute()
    input.signal?.throwIfAborted()
    if (packageCount(inventory) > 0 && !routeIsExact(route))
      return {
        ok: false,
        message:
          "No Gambit Builder route is configured. Set its provider/model in Models, then initialize again.",
      }
    let run: GambitRun
    try {
      run = this.createRun(
        parent,
        projectKey,
        stored.id,
        "initialize",
        route,
        prompt.hash,
        inventory.executionSpan,
      )
    } catch (error) {
      const existing = this.store.openRun(projectKey)
      if (existing) return { ok: true, runID: existing.id }
      return {
        ok: false,
        message: `Could not create the initialization record: ${safeError(error)}`,
      }
    }
    this.scheduleInitialization(parent, projectKey)
    if (packageCount(inventory) === 0) {
      this.store.patchRun(run.id, {
        replyText:
          "No direct imports with a resolved package version were found; no Builder call was needed.",
      })
      this.store.moveRun(run.id, "completed", {
        reason: "No resolved package use was available for research.",
      })
    } else this.deps.wake()
    return { ok: true, runID: run.id }
  }

  async retry(input: { sessionID: string }): Promise<GambitOperation> {
    const parent = await this.parent(input.sessionID)
    if (!parent)
      return { ok: false, message: "Retry from a live Architect session in this project." }
    const projectKey = await this.projectKey()
    const open = this.store.openRun(projectKey)
    if (open) return { ok: true, runID: open.id }
    const previous = this.store.latestRun(projectKey)
    if (
      !previous ||
      !["partial", "failed", "cancelled", "deferred-no-parent"].includes(previous.state)
    )
      return {
        ok: false,
        message: "There is no failed, partial, cancelled or deferred run to retry.",
      }
    const inventory = this.store.inventory(previous.inventoryID)
    if (!inventory)
      return { ok: false, message: "The prior inventory is unavailable; initialize again." }
    const route = await this.deps.configuredRoute()
    if (packageCount(inventory.inventory) > 0 && !routeIsExact(route))
      return {
        ok: false,
        message: "No Gambit Builder route is configured. Set it in Models before retrying.",
      }
    const prompt = gambitBuilderPrompt(inventory.inventory)
    try {
      const run = this.createRun(
        parent,
        projectKey,
        inventory.id,
        previous.purpose,
        route,
        prompt.hash,
      )
      this.deps.wake()
      return { ok: true, runID: run.id }
    } catch (error) {
      return { ok: false, message: `Could not create the retry record: ${safeError(error)}` }
    }
  }

  async reviewNow(input: { sessionID: string; signal?: AbortSignal }): Promise<GambitOperation> {
    const parent = await this.parent(input.sessionID)
    if (!parent)
      return { ok: false, message: "Review from a live Architect session in this project." }
    const projectKey = await this.projectKey()
    const settings = this.store.settings(projectKey)
    if (settings.initializedAt === null)
      return { ok: false, message: "Initialize Gambits before requesting a review." }
    const open = this.store.openRun(projectKey)
    if (open) return { ok: true, runID: open.id }
    const route = await this.deps.configuredRoute()
    if (!routeIsExact(route))
      return {
        ok: false,
        message: "No Gambit Builder route is configured. Set it in Models before reviewing.",
      }
    let inventory
    try {
      inventory = await this.inventoryFor(parent, input.signal)
    } catch (error) {
      input.signal?.throwIfAborted()
      return { ok: false, message: `Package inventory refresh failed: ${safeError(error)}` }
    }
    const stored = this.store.saveInventory(projectKey, inventory)
    const prompt = gambitBuilderPrompt(inventory)
    input.signal?.throwIfAborted()
    try {
      const run = this.createRun(
        parent,
        projectKey,
        stored.id,
        "review",
        route,
        prompt.hash,
        inventory.executionSpan,
      )
      this.store.setSettings(projectKey, {
        parentSessionID: parent.id,
        nextDueAt: settings.reviewInterval === "weekly" ? this.now() + WEEK_MS : null,
      })
      this.deps.wake()
      return { ok: true, runID: run.id }
    } catch (error) {
      const existing = this.store.openRun(projectKey)
      if (existing) return { ok: true, runID: existing.id }
      return { ok: false, message: `Could not create the review record: ${safeError(error)}` }
    }
  }

  async setReviewInterval(input: {
    sessionID: string
    interval: GambitReviewInterval
  }): Promise<GambitOperation> {
    const parent = await this.parent(input.sessionID)
    if (!parent)
      return {
        ok: false,
        message: "Change review policy from a live Architect session in this project.",
      }
    const projectKey = await this.projectKey()
    const settings = this.store.settings(projectKey)
    if (input.interval === "weekly" && settings.initializedAt === null)
      return { ok: false, message: "Initialize Gambits before enabling weekly review." }
    this.store.setSettings(projectKey, {
      reviewInterval: input.interval,
      nextDueAt: input.interval === "weekly" ? this.now() + WEEK_MS : null,
      parentSessionID: parent.id,
    })
    if (input.interval === "off") {
      const open = this.store.openRun(projectKey)
      if (open?.purpose === "review") await this.cancelRun(open, "Weekly review was turned off.")
    }
    this.deps.wake()
    return { ok: true, runID: this.store.openRun(projectKey)?.id ?? null }
  }

  async read() {
    const projectKey = await this.projectKey()
    const settings = this.store.settings(projectKey)
    const inventory = this.store.latestInventory(projectKey)
    const latest = this.store.latestRun(projectKey)
    const route = await this.deps.configuredRoute().catch(() => null)
    const inventorySummary: Omit<PackageInventory, "repositoryMap"> | null = inventory
      ? (({ repositoryMap: _repositoryMap, executionSpan: _executionSpan, ...summary }) => summary)(
          inventory.inventory as PackageInventory & {
            executionSpan?: { startedAt: number; endedAt: number }
          },
        )
      : null
    return {
      projectKey,
      reviewInterval: settings.reviewInterval,
      initializedAt: settings.initializedAt,
      nextDueAt: settings.nextDueAt,
      route,
      deliveryPolicy: deliveryPolicy(this.deps.repository, projectKey),
      inventory: inventorySummary,
      latestRun: latest
        ? {
            id: latest.id,
            purpose: latest.purpose,
            state: latest.state,
            parentSessionID: latest.parentSessionID,
            route: latest.route,
            startedAt: latest.startedAt,
            updatedAt: latest.updatedAt,
            finishedAt: latest.finishedAt,
            error: latest.error,
            inputTokens: latest.inputTokens,
            outputTokens: latest.outputTokens,
            cacheReadTokens: latest.cacheReadTokens,
            selections: this.store.selections(latest.id),
          }
        : null,
      candidates: this.store.candidates(projectKey, 100).map((candidate) => ({
        id: candidate.id,
        gambitID: candidate.gambitID,
        revision: candidate.revision,
        runID: candidate.runID,
        packageName: candidate.packageName,
        packageVersion: candidate.packageVersion,
        state: candidate.state,
        payload: candidate.payload,
        createdAt: candidate.createdAt,
      })),
      history: this.deps.repository.read((db) =>
        db
          .query<
            {
              sequence: number
              id: string
              task_id: string
              task_state: string | null
              attempt_state: string | null
              receipt_json: string
              created_at: number
            },
            [string, number]
          >(
            `SELECT d.sequence,d.id,d.task_id,n.state AS task_state,a.state AS attempt_state,
                    d.receipt_json,d.created_at
             FROM gambit_deliveries d
             LEFT JOIN runner_attempts a ON a.id=d.attempt_id
             LEFT JOIN runner_nodes n ON n.plan_id=a.plan_id AND n.task_id=d.task_id
             WHERE d.project_key=?
             ORDER BY d.sequence DESC LIMIT ?`,
          )
          .all(projectKey, 100)
          .map((row) => ({
            sequence: row.sequence,
            id: row.id,
            taskID: row.task_id,
            taskState: row.task_state,
            attemptState: row.attempt_state,
            receipt: JSON.parse(row.receipt_json) as unknown,
            createdAt: row.created_at,
          })),
      ),
    }
  }

  async setDeliveryPolicy(input: {
    sessionID: string
    enabled: boolean
    trials: boolean
  }): Promise<GambitOperation> {
    if (!(await this.parent(input.sessionID)))
      return { ok: false, message: "Change delivery policy from a live Architect in this project." }
    setDeliveryPolicy(this.deps.repository, await this.projectKey(), input)
    return { ok: true, runID: null }
  }

  async attributeRegression(input: {
    sessionID: string
    candidateID: string
    evidenceID: string
    reason: string
  }): Promise<GambitOperation> {
    if (!(await this.parent(input.sessionID)))
      return { ok: false, message: "Attribute a regression from a live same-project Architect." }
    try {
      recordRegression(
        this.deps.repository,
        { ...input, projectKey: await this.projectKey() },
        this.now(),
      )
      this.deps.wake()
      return { ok: true, runID: null }
    } catch (error) {
      return { ok: false, message: safeError(error) }
    }
  }

  private async cancelRun(run: GambitRun, reason: string) {
    if (["queued", "waiting-capacity"].includes(run.state)) {
      this.store.patchRun(run.id, { error: reason })
      this.store.moveRun(run.id, "cancelling", { reason })
      if (!(await this.deps.host.stop(run.sessionID, run.messageID))) return
      if (run.capacityRequestID)
        await this.deps.capacity.releaseNativeRequest(run.capacityRequestID).catch(() => false)
      this.store.patchRun(run.id, { error: reason })
      this.store.moveRun(run.id, "cancelled", { reason })
      return
    }
    if (run.state === "creating" || run.state === "running") {
      this.store.patchRun(run.id, { error: reason })
      this.store.moveRun(run.id, "cancelling", { reason })
      await this.deps.host.stop(run.sessionID, run.messageID)
    }
  }

  async tick(): Promise<void> {
    if (this.disposed) return
    if (this.tickPromise) return this.tickPromise
    this.tickPromise = this.advance().finally(() => {
      this.tickPromise = undefined
    })
    return this.tickPromise
  }

  /**
   * Reconcile one native Builder after its input becomes idle. The lookup is
   * project-scoped and the session must be the durable run binding, so an idle
   * event from another Builder cannot wake or advance this run.
   */
  async checkIdleSubmission(sessionID: string): Promise<boolean> {
    const run = this.store.openRun(await this.projectKey())
    if (!run || run.sessionID !== sessionID) return false
    if (run.state !== "running" && run.state !== "cancelling") return false
    await this.advanceOpenRun(run)
    return true
  }

  /** Retire the local coordinator, not the durable native run a replacement core will resume. */
  async dispose() {
    this.disposed = true
    this.lifetime.abort()
    await this.tickPromise?.catch(() => undefined)
  }

  private async advance() {
    const projectKey = await this.projectKey()
    // Settle native work and release shared capacity before awaiting advisory
    // accounting reads. Accounting can block this tick's review, not dispatch.
    const open = this.store.openRun(projectKey)
    if (open) await this.advanceOpenRun(open)
    if (this.disposed) return
    try {
      await reconcileEvaluation(
        this.deps.repository,
        projectKey,
        this.now(),
        this.deps.readEconomicPrices,
        this.lifetime.signal,
      )
    } catch (error) {
      console.warn("Gambit evaluation reconciliation failed", safeError(error))
    }
    if (!open && !this.disposed) await this.startDueReview(projectKey)
  }

  private async advanceOpenRun(open: GambitRun) {
    try {
      if (open.state === "running" || open.state === "cancelling") await this.observeRun(open)
      else await this.advanceRun(open)
    } catch (error) {
      const message = `Gambit Builder coordinator failed: ${safeError(error)}`
      const current = this.store.run(open.id)!
      // Admission or observation may have committed before its acknowledgement failed.
      // Retain the recorded child/input and capacity until native facts settle that intent.
      if (
        ["creating", "running", "cancelling"].includes(current.state) &&
        !(await builderEffectRejected(this.deps.host, current))
      )
        this.store.patchRun(open.id, { error: message })
      else await this.failRun(current, message)
    }
  }

  private async startDueReview(projectKey: string) {
    const now = this.now()
    const settings = this.store.settings(projectKey)
    if (!weeklyReviewDue(settings, now)) return
    const latest = this.store.latestInventory(projectKey)
    const parentID = settings.parentSessionID
    const claim = (record: () => void) =>
      claimWeeklyReview(
        this.deps.repository,
        this.store,
        projectKey,
        settings.nextDueAt!,
        now + WEEK_MS,
        record,
      )
    if (!latest || !parentID) {
      this.store.setSettings(projectKey, { nextDueAt: now + WEEK_MS })
      return
    }
    const route = await this.deps.configuredRoute().catch(() => null)
    const parent = await this.parent(parentID)
    if (!parent) {
      claim(() => {
        const run = this.createRun(
          {
            found: true,
            id: parentID,
            projectID: this.deps.projectID,
            agent: "architect",
            directory: latest.workspaceDirectory,
            archived: false,
            updatedAt: now,
          },
          projectKey,
          latest.id,
          "review",
          route,
          latest.inventoryHash,
        )
        this.store.patchRun(run.id, {
          error:
            "Weekly review was deferred because its parent Architect session is no longer live.",
        })
        this.store.moveRun(run.id, "deferred-no-parent", {
          reason: "The stored parent session is not a live same-project Architect.",
        })
      })
      return
    }
    if (!routeIsExact(route)) {
      claim(() => {
        const run = this.createRun(
          parent,
          projectKey,
          latest.id,
          "review",
          null,
          latest.inventoryHash,
        )
        this.store.patchRun(run.id, {
          error: "No configured Gambit Builder route; weekly research was not dispatched.",
        })
        this.store.moveRun(run.id, "failed", { reason: "No configured Builder route." })
      })
      return
    }
    await this.refreshWeeklyReview(projectKey, parent, route, latest, claim)
  }

  private async refreshWeeklyReview(
    projectKey: string,
    parent: Parent,
    route: ModelPolicy,
    latest: { id: string; inventoryHash: string },
    claim: (record: () => void) => boolean,
  ) {
    try {
      const inventory = await this.inventoryFor(parent, this.lifetime.signal)
      if (this.disposed) return
      if (this.store.settings(projectKey).reviewInterval !== "weekly") return
      const stored = this.store.saveInventory(projectKey, inventory)
      const prompt = gambitBuilderPrompt(inventory)
      claim(() => {
        const unchanged =
          reviewDataKey(this.deps.repository, projectKey, inventory.inventoryHash) ===
          lastReviewKey(this.deps.repository, projectKey)
        const run = this.createRun(
          parent,
          projectKey,
          stored.id,
          "review",
          route,
          prompt.hash,
          inventory.executionSpan,
        )
        if (unchanged || packageCount(inventory) === 0) {
          this.store.patchRun(run.id, {
            replyText: "No new evaluation or package-use data; weekly review skipped inference.",
          })
          this.store.moveRun(run.id, "completed", {
            reason: "No new data; no capacity was acquired and no native input was sent.",
          })
        }
        this.store.setSettings(projectKey, {
          parentSessionID: parent.id,
        })
      })
    } catch (error) {
      if (this.disposed) return
      claim(() => {
        const run = this.createRun(
          parent,
          projectKey,
          latest.id,
          "review",
          route,
          latest.inventoryHash,
          null,
        )
        this.store.patchRun(run.id, {
          error: `Weekly inventory refresh failed: ${safeError(error)}`,
        })
        this.store.moveRun(run.id, "failed", { reason: "Inventory refresh failed." })
      })
      return
    }
    this.deps.wake()
  }

  private async advanceRun(run: GambitRun) {
    const inventory = this.store.inventory(run.inventoryID)
    if (!inventory) return this.failRun(run, "The Gambit run's immutable inventory is unavailable.")
    const existing = await this.deps.host.observe(run.sessionID, run.messageID)
    if (!this.launchable(run)) return
    if (existing.found && !this.ownsChild(run, inventory, existing))
      return this.failRun(run, "The native child session does not match this Gambit run.")
    if (await this.resumeObservedChild(run, existing)) return
    let current = run
    if (!existing.found && !(await this.parent(run.parentSessionID))) {
      return this.deferForParent(run)
    }
    if (current.state === "deferred-no-parent") {
      this.store.moveRun(current.id, "queued", { reason: "A live parent is available again." })
      current = this.store.run(current.id)!
    }
    const requestID = await this.admitRun(current, existing.found ? existing.id : undefined)
    if (!requestID) return
    return this.createOrResumeChild(current, inventory, requestID, existing)
  }

  private async resumeObservedChild(run: GambitRun, observation: GambitSessionObservation) {
    if (!observation.found || !observation.inputState || observation.inputState === "missing")
      return false
    let current = run
    if (current.state === "deferred-no-parent") {
      this.store.moveRun(current.id, "queued", { sessionID: observation.id, resumed: true })
      current = this.store.run(current.id)!
    }
    const requestID = await this.ensureAdmission(current, observation.id)
    await this.deps.capacity.bindNativeChild(requestID, observation.id)
    if (!(await this.admissionStillWanted(current, requestID))) return
    if (current.state === "queued") {
      this.store.moveRun(current.id, "waiting-capacity", {
        sessionID: observation.id,
        resumed: true,
      })
      current = this.store.run(current.id)!
    }
    if (current.state === "waiting-capacity")
      this.store.moveRun(current.id, "creating", { sessionID: observation.id, resumed: true })
    current = this.store.run(current.id)!
    if (current.state === "creating")
      this.store.moveRun(current.id, "running", { sessionID: observation.id, resumed: true })
    await this.observeRun(this.store.run(current.id)!)
    return true
  }

  private async deferForParent(run: GambitRun) {
    if (run.capacityRequestID)
      await this.deps.capacity.releaseNativeRequest(run.capacityRequestID).catch(() => false)
    if (run.state === "deferred-no-parent") return
    this.store.patchRun(run.id, {
      capacityRequestID: null,
      error: "Run deferred because the parent Architect session is no longer live.",
    })
    this.store.moveRun(run.id, "deferred-no-parent", {
      reason: "A live parent is required before creating the native child.",
    })
  }

  private async admitRun(run: GambitRun, existingSessionID?: string) {
    let requestID = await this.ensureAdmission(run, existingSessionID)
    let admitted = await this.deps.capacity.tryAdmitNative(requestID)
    if (admitted === "unavailable") {
      requestID = await this.ensureAdmission(run, existingSessionID, true)
      admitted = await this.deps.capacity.tryAdmitNative(requestID)
    }
    if (!(await this.admissionStillWanted(run, requestID))) return undefined
    if (admitted === "admitted" || admitted === "already-admitted") return requestID
    if (run.state === "queued")
      this.store.moveRun(run.id, "waiting-capacity", { capacityRequestID: requestID })
    return undefined
  }

  private async ensureAdmission(run: GambitRun, existingSessionID?: string, refresh = false) {
    if (!refresh && run.capacityRequestID) return run.capacityRequestID
    const requestID = await this.deps.capacity.ensureNativeQueued({
      parentSessionID: run.parentSessionID,
      toolCallID: `gambit-${run.id}`,
      agent: "gambit-builder",
      description: `Gambit Builder ${run.purpose} ${run.id}`,
      ...(existingSessionID ? { existingSessionID } : {}),
    })
    this.store.patchRun(run.id, { capacityRequestID: requestID })
    return requestID
  }

  private async createOrResumeChild(
    run: GambitRun,
    inventory: NonNullable<ReturnType<GambitStore["inventory"]>>,
    requestID: string,
    existing: GambitSessionObservation,
  ) {
    if (!(await this.parentAvailableForCreation(run, requestID, existing))) return
    if (!this.launchable(run)) return
    const created = await this.createNativeChild(run, inventory, requestID)
    if (created === undefined) return
    if (this.disposed) return
    if (!this.launchable(run)) {
      await this.deps.host.stop(run.sessionID, run.messageID)
      return
    }
    if (await this.resumeCreatedChild(run, inventory)) return
    await this.promptBuilder(run, inventory)
  }

  private launchable(run: GambitRun) {
    return (
      !this.disposed &&
      ["queued", "waiting-capacity", "creating"].includes(this.store.run(run.id)!.state)
    )
  }

  private async admissionStillWanted(run: GambitRun, requestID: string) {
    if (this.launchable(run)) return true
    if (!this.disposed && this.store.run(run.id)?.state !== "cancelling")
      await this.deps.capacity.releaseNativeRequest(requestID)
    return false
  }

  private async parentAvailableForCreation(
    run: GambitRun,
    requestID: string,
    existing: GambitSessionObservation,
  ) {
    if (existing.found || (await this.parent(run.parentSessionID))) return true
    await this.deps.capacity.releaseNativeRequest(requestID).catch(() => false)
    this.store.patchRun(run.id, {
      capacityRequestID: null,
      error: "Run deferred because its parent Architect session stopped before child creation.",
    })
    this.store.moveRun(run.id, "deferred-no-parent", {
      reason: "Parent revalidation failed immediately before native session creation.",
    })
    return false
  }

  private async createNativeChild(
    run: GambitRun,
    inventory: NonNullable<ReturnType<GambitStore["inventory"]>>,
    requestID: string,
  ) {
    if (!run.route) {
      await this.deps.capacity.releaseNativeRequest(requestID).catch(() => false)
      await this.failRun(
        run,
        "No exact Gambit Builder route was recorded; no native session was created.",
      )
      return undefined
    }
    if (run.state === "queued")
      this.store.moveRun(run.id, "waiting-capacity", { capacityRequestID: requestID })
    if (this.store.run(run.id)?.state === "waiting-capacity")
      this.store.moveRun(run.id, "creating", { capacityRequestID: requestID })
    const created = await this.deps.host.create({
      id: run.sessionID,
      parentSessionID: run.parentSessionID,
      projectID: this.deps.projectID,
      directory: inventory.workspaceDirectory,
      route: run.route,
      title: `Gambit Builder ${run.purpose}`,
      runID: run.id,
    })
    const bound =
      (await this.deps.capacity.bindNativeChild(requestID, run.sessionID)) ||
      (await this.deps.capacity.nativeExecution(run.sessionID))?.id === requestID
    if (!bound)
      throw new Error("Native Gambit child did not bind to its delegated capacity admission")
    return created
  }

  private async resumeCreatedChild(
    run: GambitRun,
    inventory: NonNullable<ReturnType<GambitStore["inventory"]>>,
  ) {
    const observation = await this.deps.host.observe(run.sessionID, run.messageID)
    if (!observation.found)
      throw new Error("The created native Builder session could not be read back.")
    if (observation.found && !this.ownsChild(run, inventory, observation))
      return this.failRun(run, "The existing native session does not match this Gambit run.").then(
        () => true,
      )
    if (observation.inputState && observation.inputState !== "missing") {
      const current = this.store.run(run.id)!
      if (current.state === "creating")
        this.store.moveRun(run.id, "running", { sessionID: run.sessionID, resumed: true })
      await this.observeRun(this.store.run(run.id)!)
      return true
    }
    return false
  }

  private async promptBuilder(
    run: GambitRun,
    inventory: NonNullable<ReturnType<GambitStore["inventory"]>>,
  ) {
    if (!this.launchable(run)) return
    await this.openCompletion(run)
    const prompt = this.promptFor(run, inventory.inventory)
    await this.deps.host.prompt({
      sessionID: run.sessionID,
      messageID: run.messageID,
      text: prompt.text,
    })
    if (this.disposed) return
    const current = this.store.run(run.id)!
    if (current.state === "cancelling") {
      await this.deps.host.stop(run.sessionID, run.messageID)
      return
    }
    if (current.state === "creating")
      this.store.moveRun(run.id, "running", {
        sessionID: run.sessionID,
        messageID: run.messageID,
        promptHash: run.inputHash,
      })
  }

  private async observeRun(run: GambitRun) {
    if (run.state === "cancelling") {
      if (!(await this.deps.host.stop(run.sessionID, run.messageID))) return
    }
    const observation = await this.deps.host.observe(run.sessionID, run.messageID)
    if (!observation.found) {
      if (run.state === "cancelling") return this.settleRun(run, observation, "interrupted")
      return this.failRun(run, "The native Gambit Builder session is no longer available.")
    }
    const inventory = this.store.inventory(run.inventoryID)
    if (!inventory || !this.ownsChild(run, inventory, observation))
      return this.failRun(run, "The native child session does not match this Gambit run.")
    if (observation.inputState === "superseded")
      return this.failRun(
        run,
        "A later input took over the Builder session; it was left untouched.",
      )
    if (run.state === "cancelling") return this.settleRun(run, observation, "interrupted")
    if (observation.inputState === "missing") {
      await this.openCompletion(run)
      await this.deps.host.prompt({
        sessionID: run.sessionID,
        messageID: run.messageID,
        text: this.promptFor(run, inventory.inventory).text,
      })
      return
    }
    if (observation.inputState !== "settled") return
    const completion = this.completionRoute(run)
    if (completion && completion.inputID !== run.messageID)
      return this.failRun(run, "The Gambit completion input does not match the native input.")
    if (completion && observation.outcome && observation.outcome !== "succeeded")
      return this.settleRun(run, observation, observation.outcome, completion)
    if (completion && !["passed", "failed"].includes(completion.routeState))
      return this.remindCompletion(run, inventory, completion)
    await this.settleRun(run, observation, observation.outcome, completion)
  }

  /** A native turn can settle without calling the end tool. Rebind one fresh input on the same session. */
  private async remindCompletion(
    run: GambitRun,
    inventory: NonNullable<ReturnType<GambitStore["inventory"]>>,
    route: RoleCompletionRoute,
  ) {
    if (route.reminderCount >= 1)
      return this.failRun(run, "Gambit Builder ended before completion after one reminder.")
    const nextInputID = messageID()
    const rebound = this.deps.repository.atomic((db) => {
      const current = db
        .query<{ state: GambitRunState; session_id: string; message_id: string }, [string]>(
          "SELECT state,session_id,message_id FROM gambit_builder_runs WHERE id=?",
        )
        .get(run.id)
      if (
        !current ||
        current.session_id !== run.sessionID ||
        current.message_id !== route.inputID ||
        (current.state !== "running" && current.state !== "creating")
      )
        return "stale" as const
      if (!rebindRoleCompletion(db, run.id, route.inputID, nextInputID)) return false
      const updated = db
        .query(
          "UPDATE gambit_builder_runs SET message_id=?,updated_at=? WHERE id=? AND session_id=? AND message_id=? AND state IN ('running','creating')",
        )
        .run(nextInputID, this.now(), run.id, run.sessionID, route.inputID)
      return updated.changes === 1
    })
    if (rebound === "stale") return
    if (!rebound) {
      const current = this.store.run(run.id)
      // Another idle observer may have won the CAS. Preserve that valid continuation.
      if (current && current.sessionID === run.sessionID && current.messageID !== route.inputID)
        return
      return this.failRun(run, "The Gambit completion route could not be rebound to its session.")
    }
    await this.deps.host.prompt({
      sessionID: run.sessionID,
      messageID: nextInputID,
      text: `${this.promptFor(run, inventory.inventory).text}\n\nThe previous native turn did not submit the Gambit completion tool. Continue the same research. ${route.routeState === "awaiting_work" ? "Submit the research result as work." : "Your work is already checked. Submit only selfEvaluation."}`,
    })
  }

  private ownsChild(
    run: GambitRun,
    inventory: NonNullable<ReturnType<GambitStore["inventory"]>>,
    observation: Parent,
  ) {
    return (
      observation.id === run.sessionID &&
      observation.projectID === this.deps.projectID &&
      observation.agent === "gambit-builder" &&
      observation.directory === inventory.workspaceDirectory &&
      observation.runID === run.id
    )
  }

  private async settleRun(
    run: GambitRun,
    observation: GambitSessionObservation,
    outcome: GambitOutcome = observation.found
      ? (observation.outcome ?? "succeeded")
      : "session-missing",
    completion?: RoleCompletionRoute,
  ) {
    const inventory = this.store.inventory(run.inventoryID)
    if (!inventory) return this.failRun(run, "The completed run's inventory is unavailable.")
    const reply = await this.readBuilderReply(run, observation)
    if (run.capacityRequestID)
      await this.deps.capacity.releaseNativeRequest(run.capacityRequestID).catch(() => false)
    this.deps.repository.atomic(() => {
      const current = this.store.run(run.id)!
      if (current.state !== "running" && current.state !== "cancelling") return
      const route = this.completionRoute(current) ?? completion
      const finalOutcome =
        current.state === "cancelling"
          ? "interrupted"
          : route?.routeState === "failed"
            ? "failed"
            : outcome
      // Read legacy final text only for runs admitted under that contract.
      const saved = this.saveBuilderResults(
        current,
        inventory,
        current.completionEnabled ? undefined : reply,
        route?.work,
      )
      const target = this.settlementTarget(current, finalOutcome, saved)
      this.store.patchRun(run.id, {
        error:
          route?.routeState === "failed"
            ? route.feedback
            : this.settlementError(current, finalOutcome, target, saved.invalid),
      })
      this.store.moveRun(run.id, target, {
        outcome: finalOutcome,
        savedSelections: saved.selections,
        savedCandidates: saved.candidates,
        invalid: saved.invalid,
        inputTokens: reply?.inputTokens ?? null,
        outputTokens: reply?.outputTokens ?? null,
        cacheReadTokens: reply?.cacheReadTokens ?? null,
      })
    })
  }

  private async readBuilderReply(run: GambitRun, observation: GambitSessionObservation) {
    if (!observation.found || observation.inputState !== "settled") return undefined
    const reply = await this.deps.host.reply(run.sessionID)
    if (!reply) return undefined
    this.store.patchRun(run.id, {
      replyText: reply.text,
      inputTokens: reply.inputTokens,
      outputTokens: reply.outputTokens,
      cacheReadTokens: reply.cacheReadTokens,
    })
    return reply
  }

  private saveBuilderResults(
    run: GambitRun,
    inventory: NonNullable<ReturnType<GambitStore["inventory"]>>,
    reply: GambitReply | undefined,
    completedWork?: unknown,
  ): SavedBuilderResults {
    const result = isParsedBuilderResult(completedWork)
      ? completedWork
      : reply?.text
        ? parseBuilderResult(reply.text, inventory.inventory)
        : {
            validJson: false,
            selections: [],
            candidates: [],
            invalid: ["Builder returned no readable final text"],
          }
    let savedSelections = 0
    let savedCandidates = 0
    for (const selection of result.selections) {
      this.store.addSelection({
        runID: run.id,
        packageName: selection.packageName,
        packageVersion: selection.packageVersion,
        reason: selection.reason,
      })
      savedSelections++
    }
    for (const { input, use } of result.candidates) {
      const candidate = this.store.addCandidate({
        projectKey: run.projectKey,
        gambitID: input.gambitID,
        runID: run.id,
        packageName: input.packageName,
        packageVersion: input.packageVersion,
        payload: candidatePayload({ candidate: input, use, inventory: inventory.inventory }),
        at: this.now(),
      })
      if (candidate.runID === run.id) savedCandidates++
    }
    return {
      validJson: result.validJson,
      invalid: result.invalid,
      selections: savedSelections,
      candidates: savedCandidates,
    }
  }

  private settlementTarget(
    run: GambitRun,
    outcome: GambitOutcome,
    saved: SavedBuilderResults,
  ): GambitRunState {
    const useful =
      this.store.runCandidateCount(run.id) > 0 || saved.candidates > 0 || saved.selections > 0
    if (run.state === "cancelling") return useful ? "partial" : "cancelled"
    if (outcome === "failed" || outcome === "interrupted") return useful ? "partial" : "failed"
    if (saved.validJson && saved.invalid.length === 0) return "completed"
    return useful ? "partial" : "failed"
  }

  private settlementError(
    run: GambitRun,
    outcome: GambitOutcome,
    target: GambitRunState,
    invalid: string[],
  ) {
    if (outcome === "failed" || outcome === "interrupted")
      return `Native Builder execution ended with ${outcome}.`
    if (run.state === "cancelling")
      return "Builder run was disabled after preserving any completed results."
    if (target === "failed") return invalid.join("; ") || "Builder produced no usable result."
    if (target === "partial") return invalid.join("; ") || "Builder produced partial results."
    return null
  }

  private async failRun(run: GambitRun, message: string) {
    if (run.capacityRequestID)
      await this.deps.capacity.releaseNativeRequest(run.capacityRequestID).catch(() => false)
    const current = this.store.run(run.id)
    if (
      !current ||
      ["completed", "partial", "failed", "cancelled", "deferred-no-parent"].includes(current.state)
    )
      return
    this.store.patchRun(run.id, { error: message })
    const retained =
      this.store.runCandidateCount(run.id) > 0 || this.store.selections(run.id).length > 0
    const target: GambitRunState =
      current.state === "cancelling"
        ? retained
          ? "partial"
          : "cancelled"
        : retained
          ? "partial"
          : "failed"
    this.store.moveRun(run.id, target, { reason: message, retainedResults: retained })
  }
}

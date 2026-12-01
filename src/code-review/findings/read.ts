import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import type { CodeReviewResolver } from "../comparisons/resolver.ts"
import {
  ReviewFindingSchema,
  type FindingProviderState,
  type ReviewFinding,
  type ReviewFindingsPage,
  type ReviewFindingsSelection,
} from "./contract.ts"
import { FindingInventory } from "./inventory.ts"
import { findingOf, shippedFindingProviders, type FindingProvider } from "./providers.ts"
import { recordedFallowProvider } from "./recorded-fallow.ts"

type Snapshot = Pick<ReviewFindingsPage, "findings" | "providers" | "comparisonID"> & {
  provider: string | undefined
}
type Collection = { snapshot: Snapshot; bytes: number }
const MAX_ROWS = 1500
const MAX_BYTES = 2_000_000
const retained = new WeakMap<CodeReviewResolver["repository"], ReviewFindingsReader>()

export function reviewFindingsReader(resolver: CodeReviewResolver) {
  const current = retained.get(resolver.repository)
  if (current) return current
  const reader = new ReviewFindingsReader(resolver, [
    ...shippedFindingProviders,
    recordedFallowProvider,
  ])
  retained.set(resolver.repository, reader)
  return reader
}

/** A bounded page snapshot. Only projected facts are retained, never source bytes. */
export class ReviewFindingsReader {
  private readonly key = randomBytes(32)
  private readonly snapshots = new Map<string, Snapshot>()
  private running = 0

  constructor(
    private readonly resolver: CodeReviewResolver,
    private readonly providers: readonly FindingProvider[],
  ) {}

  private cursor(key: string, offset: number): string {
    const payload = `${key}.${offset}`
    return `${payload}.${createHmac("sha256", this.key).update(payload).digest("hex")}`
  }

  private resume(request: ReviewFindingsSelection & { cursor: string }, limit: number) {
    const { comparisonID, provider, cursor } = request
    const [key, position] = cursor.split(".")
    const offset = Number(position)
    const saved = key ? this.snapshots.get(key) : undefined
    const expected = key ? this.cursor(key, offset) : ""
    const authentic =
      Buffer.byteLength(expected) === Buffer.byteLength(cursor) &&
      timingSafeEqual(Buffer.from(expected), Buffer.from(cursor))
    if (
      !key ||
      !saved ||
      saved.comparisonID !== comparisonID ||
      saved.provider !== provider ||
      !Number.isSafeInteger(offset) ||
      offset <= 0 ||
      offset >= saved.findings.length ||
      !authentic
    )
      throw new Error(
        "Findings page expired or does not match this comparison; read the first page again",
      )
    return this.page(saved, key, offset, limit)
  }

  async read(request: ReviewFindingsSelection, signal: AbortSignal): Promise<ReviewFindingsPage> {
    signal.throwIfAborted()
    const { comparisonID, provider, cursor } = request
    const comparison = this.resolver.store.comparison(comparisonID)
    if (!comparison?.available || comparison.identity.projectID !== this.resolver.projectID)
      throw new Error("Pinned findings comparison is unavailable")
    const selected = this.providers.filter((entry) => !provider || entry.provider === provider)
    if (!selected.length) throw new Error("Unknown review findings provider")
    const limit = request.limit ?? 50
    if (cursor) return this.resume({ ...request, cursor }, limit)
    if (this.running >= 2)
      return {
        comparisonID,
        providers: selected.map(({ provider, version }) => ({
          provider,
          version,
          state: "pending",
          reason: "analysis-busy",
        })),
        findings: [],
        nextCursor: null,
      }

    this.running++
    try {
      const inventory = new FindingInventory(this.resolver, comparison)
      const collection: Collection = {
        snapshot: { comparisonID, provider, providers: [], findings: [] },
        bytes: 0,
      }
      for (const entry of selected) {
        signal.throwIfAborted()
        await this.collect(collection, entry, inventory, signal)
      }
      signal.throwIfAborted()
      return this.retainFirstPage(collection.snapshot, limit)
    } finally {
      this.running--
    }
  }

  private async collect(
    collection: Collection,
    entry: FindingProvider,
    inventory: FindingInventory,
    signal: AbortSignal,
  ) {
    const { snapshot } = collection
    const batch = await this.run(entry, inventory, signal)
    const status: FindingProviderState = {
      provider: entry.provider,
      version: entry.version,
      state: batch.state,
      reason: batch.reason ?? null,
    }
    snapshot.providers.push(status)
    const ids = new Set<string>()
    for (const draft of batch.findings ?? []) {
      const finding = ReviewFindingSchema.safeParse(findingOf(entry, draft))
      if (!finding.success || !this.matchesPin(finding.data, inventory)) {
        status.state = "partial"
        status.reason = "unavailable-source-pin"
        continue
      }
      if (ids.has(finding.data.id)) continue
      const size = Buffer.byteLength(JSON.stringify(finding.data))
      if (snapshot.findings.length >= MAX_ROWS || collection.bytes + size > MAX_BYTES) {
        status.state = "partial"
        status.reason = "result-limit"
        break
      }
      collection.bytes += size
      ids.add(finding.data.id)
      snapshot.findings.push(finding.data)
    }
  }

  private retainFirstPage(snapshot: Snapshot, limit: number) {
    const key = randomBytes(16).toString("hex")
    if (snapshot.findings.length > limit) {
      this.snapshots.set(key, snapshot)
      if (this.snapshots.size > 8) this.snapshots.delete(this.snapshots.keys().next().value!)
    }
    return this.page(snapshot, key, 0, limit)
  }

  private matchesPin(finding: ReviewFinding, inventory: FindingInventory): boolean {
    return [finding.location, ...finding.related].every(({ source }) => {
      try {
        const pinned = inventory.location(source.side, source.path)?.source
        return pinned !== undefined && JSON.stringify(pinned) === JSON.stringify(source)
      } catch {
        return false
      }
    })
  }

  private page(snapshot: Snapshot, key: string, offset: number, limit: number): ReviewFindingsPage {
    return {
      comparisonID: snapshot.comparisonID,
      providers: snapshot.providers,
      findings: snapshot.findings.slice(offset, offset + limit),
      nextCursor:
        offset + limit < snapshot.findings.length ? this.cursor(key, offset + limit) : null,
    }
  }

  private async run(entry: FindingProvider, inventory: FindingInventory, signal: AbortSignal) {
    const { identity } = inventory.comparison
    if (identity.mode === "live" || !identity.baseRevision || !identity.headRevision)
      return { state: "unavailable" as const, reason: "comparison-endpoints-unsupported" }
    try {
      const result = await entry.read(inventory, signal)
      signal.throwIfAborted()
      return result
    } catch {
      signal.throwIfAborted()
      return { state: "unavailable" as const, reason: "analysis-failed" }
    }
  }
}

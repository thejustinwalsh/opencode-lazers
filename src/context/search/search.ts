import { performance } from "node:perf_hooks"
import { fingerprint } from "../../identity.ts"
import type { TaskRepository } from "../../storage.ts"
import { currentSourceFiles } from "../repo-map-store.ts"
import {
  SourceExpandInputSchema,
  SourceSearchInputSchema,
  SourceSearchOutputSchema,
  type SourceExpandInput,
  type SourceExpandOutput,
  type SourceSearchInput,
  type SourceSearchOutput,
} from "./contract.ts"
import { expandSourceHits } from "./expand.ts"
import { indexSelectedSources } from "./indexer.ts"
import { DEFAULT_LIMIT, currentRevision, type Permission, type Principal } from "./model.ts"
import { queryTerms } from "./ranking.ts"
import { ContextSourceSearchStore } from "./store.ts"

export class ContextSourceSearch {
  private readonly store: ContextSourceSearchStore
  private readonly workspaceID: string

  constructor(
    readonly root: string,
    readonly repository: TaskRepository,
    readonly allow: Permission,
  ) {
    this.store = new ContextSourceSearchStore(repository)
    this.workspaceID = fingerprint({ workspace: root })
  }

  async search(
    principal: Principal,
    input: SourceSearchInput,
    countTokens: (text: string) => Promise<number>,
  ): Promise<SourceSearchOutput> {
    const args = SourceSearchInputSchema.parse(input)
    principal.signal?.throwIfAborted()
    const started = performance.now()
    const cpuStart = process.cpuUsage()
    const rssBeforeBytes = process.memoryUsage().rss
    const terms = queryTerms(args.query)
    const [selection, revision] = await Promise.all([
      currentSourceFiles(this.repository, this.root, this.repository.projectDirectory),
      currentRevision(this.root),
    ])
    const selectionID = fingerprint({
      definition: selection.definition,
      profileRevision: selection.profileRevision,
    })
    const indexed = await indexSelectedSources({
      root: this.root,
      allow: this.allow,
      principal,
      workspaceID: this.workspaceID,
      selectionID,
      revision,
      files: selection.files,
      args,
      terms,
      store: this.store,
    })
    const hits = indexed.candidates
      .slice(0, args.limit ?? DEFAULT_LIMIT)
      .map(({ path: _path, qualifiedName: _name, ...hit }) => hit)
    let contextTokens: number | null = null
    try {
      contextTokens = await countTokens(
        hits.map((hit) => `${hit.source.path}\n${hit.context}`).join("\n"),
      )
    } catch {
      // Token measurement is optional when the host's tokenizer is unavailable.
    }
    const cpu = process.cpuUsage(cpuStart)
    return SourceSearchOutputSchema.parse({
      query: args.query,
      hits,
      hasMore: indexed.totalCandidates > hits.length,
      coverage: {
        status: indexed.reason ? "partial" : "complete",
        selectedFiles: indexed.selectedFiles,
        scannedFiles: indexed.scannedFiles,
        omittedFiles: indexed.omittedFiles,
        reason: indexed.reason,
      },
      metrics: {
        elapsedMs: performance.now() - started,
        processCpuMs: (cpu.user + cpu.system) / 1_000,
        rssBeforeBytes,
        rssAfterBytes: process.memoryUsage().rss,
        filesRead: indexed.metrics.filesRead,
        bytesRead: indexed.metrics.bytesRead,
        cacheHits: indexed.metrics.cacheHits,
        parsedFiles: indexed.metrics.parsedFiles,
        indexedFactBytes: indexed.metrics.indexedFactBytes,
        indexingElapsedMs: indexed.metrics.indexingElapsedMs,
        indexingCpuMs: indexed.metrics.indexingCpuMs,
        indexingRssBeforeBytes: indexed.metrics.indexingRssBeforeBytes,
        indexingRssAfterBytes: indexed.metrics.indexingRssAfterBytes,
        contextTokens,
      },
    })
  }

  async expand(principal: Principal, input: SourceExpandInput): Promise<SourceExpandOutput> {
    const args = SourceExpandInputSchema.parse(input)
    return await expandSourceHits({
      root: this.root,
      repository: this.repository,
      store: this.store,
      allow: this.allow,
      principal,
      workspaceID: this.workspaceID,
      args,
    })
  }
}

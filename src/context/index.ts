import { workerURL } from "../worker-url.ts"
import { realpathSync } from "node:fs"
import { join } from "node:path"
import { Worker } from "node:worker_threads"
import type { TaskRepository } from "../storage.ts"
import type { TaskProposal } from "../task.ts"
import {
  RepositorySnapshotStore,
  type RepositorySnapshotWorker,
  type RepositorySnapshotRequest,
} from "./repository-snapshots.ts"
import { readSource, validSourcePath } from "./source.ts"
import {
  boundSourceBase,
  type TaskSourcePrincipal as Principal,
  type TaskSourcePermission as Permission,
} from "./task-source-origin.ts"
import { taskSources } from "./task-sources.ts"
import { ContextSourceSearch } from "./search/search.ts"
import type {
  SourceExpandInput,
  SourceExpandOutput,
  SourceSearchInput,
  SourceSearchOutput,
} from "./search/contract.ts"

type Compressed = { files: { path: string; content: string }[]; denied: string[] }

/** Prompt budget for the named files' source context; paths past it are listed, not dropped. */
const sourceContextTokens = 24_000
const compressible = /\.(?:[cm]?[jt]sx?|py|rs|go|java|rb|c|cpp|h|cs|swift|kt)$/

/** Tree-sitter outlines of a few named files, computed in a worker thread. */
async function compress(
  root: string,
  files: { path: string; content: string }[],
  signal?: AbortSignal,
): Promise<Compressed> {
  signal?.throwIfAborted()
  const worker = new Worker(workerURL("./processor", import.meta.url))
  let abort: (() => void) | undefined
  try {
    return await new Promise<Compressed>((resolve, reject) => {
      abort = () => reject(signal?.reason ?? new Error("Aborted"))
      signal?.addEventListener("abort", abort, { once: true })
      if (signal?.aborted) return abort()
      worker.once("error", reject)
      worker.once("message", (data: { ok: boolean; error?: string } & Compressed) =>
        data.ok ? resolve(data) : reject(new Error(data.error)),
      )
      worker.postMessage({
        root,
        files: files.map((file) => ({
          ...file,
          level: compressible.test(file.path) ? ("compress" as const) : ("directory-only" as const),
        })),
      })
    })
  } finally {
    if (abort) signal?.removeEventListener("abort", abort)
    void worker.terminate()
  }
}

/**
 * Source context for a task, and remote repository snapshots. Local orientation is the
 * repository map; this class only reads the files a task names.
 */
export class ProjectIndex {
  private readonly repositorySnapshots: RepositorySnapshotStore
  private readonly searchIndex: ContextSourceSearch
  private counter?: import("repomix").TokenCounter
  private readonly canonical: string
  constructor(
    readonly root: string,
    readonly cacheDirectory: string,
    private readonly repository: TaskRepository,
    readonly allow: Permission,
    repositoryWorker?: RepositorySnapshotWorker,
  ) {
    this.root = realpathSync(root)
    this.canonical = realpathSync(repository.projectDirectory)
    this.repositorySnapshots = new RepositorySnapshotStore(
      join(cacheDirectory, "repositories"),
      repository,
      repositoryWorker,
    )
    this.searchIndex = new ContextSourceSearch(this.root, repository, allow)
  }
  private async tokenizer() {
    if (!this.counter) {
      const { TokenCounter } = await import("repomix")
      this.counter = new TokenCounter("o200k_base")
      await this.counter.init()
    }
    return this.counter
  }
  async countTokens(text: string): Promise<number> {
    return (await this.tokenizer()).countTokens(text)
  }

  /**
   * The source the task names (referenced paths and line ranges, else its write scope), read from
   * the checkout now: compressed outlines for code, full text otherwise or with line ranges.
   */
  async taskContext(principal: Principal, proposal: TaskProposal, findings: string[] = []) {
    const { references, sources, unavailable } = await taskSources({
      root: this.root,
      canonical: this.canonical,
      base:
        this.root === this.canonical
          ? "HEAD"
          : (boundSourceBase(this.repository, principal.sessionID, this.root) ?? "HEAD"),
      principal: { ...principal, readFrom: this.root },
      proposal,
      findings,
      allow: this.allow,
    })
    const outlines = new Map<string, string>()
    const excluded = new Set<string>()
    for (const workspace of new Set(sources.map((source) => source.workspace))) {
      const packed = await compress(
        workspace,
        sources.filter((source) => source.workspace === workspace),
        principal.signal,
      )
      for (const file of packed.files) outlines.set(file.path, file.content)
      for (const path of packed.denied) {
        excluded.add(path)
        unavailable.push({ path, workspace, reason: "excluded by source security check" })
      }
    }
    const counter = await this.tokenizer()
    const deferred: { path: string; workspace: string }[] = []
    const entries: { path: string; workspace: string; level: "full" | "outline"; text: string }[] =
      []
    let tokens = 0
    for (const file of sources) {
      if (excluded.has(file.path)) continue
      const ranges = references.get(file.path) ?? []
      const lines = file.content.split("\n")
      const outline = ranges.length === 0 && Boolean(outlines.get(file.path))
      const text = ranges.length
        ? ranges
            .map(
              ({ start, end }) =>
                `[Lines ${start}-${Math.min(end, lines.length)}]\n${lines.slice(start - 1, end).join("\n")}`,
            )
            .join("\n")
        : outline
          ? outlines.get(file.path)!
          : file.content
      const cost = counter.countTokens(file.workspace + file.path + text)
      if (tokens + cost > sourceContextTokens) {
        deferred.push({ path: file.path, workspace: file.workspace })
        continue
      }
      tokens += cost
      entries.push({
        path: file.path,
        workspace: file.workspace,
        level: outline ? "outline" : "full",
        text,
      })
    }
    return { workspace: this.root, tokens, entries, deferred, unavailable }
  }

  /** Read bounded package/source inputs only after native project-index permission succeeds. */
  async readPackageFile(
    principal: Principal,
    path: string,
    maxBytes: number,
  ): Promise<string | undefined> {
    principal.signal?.throwIfAborted()
    if (!validSourcePath(path) || !Number.isSafeInteger(maxBytes) || maxBytes < 1) return undefined
    if (!(await this.allow(path, principal, this.root))) return undefined
    try {
      const content = await readSource(this.root, path, maxBytes)
      principal.signal?.throwIfAborted()
      return content
    } catch {
      principal.signal?.throwIfAborted()
      return undefined
    }
  }

  async repositorySnapshot(principal: Principal, input: RepositorySnapshotRequest) {
    principal.signal?.throwIfAborted()
    return await this.repositorySnapshots.create(input, principal.signal)
  }
  repositorySnapshotRead(snapshotID: string, principal: Principal) {
    principal.signal?.throwIfAborted()
    return this.repositorySnapshots.read(snapshotID, principal.signal)
  }
  async searchSources(principal: Principal, input: SourceSearchInput): Promise<SourceSearchOutput> {
    return await this.searchIndex.search(principal, input, (text) => this.countTokens(text))
  }
  async expandSources(principal: Principal, input: SourceExpandInput): Promise<SourceExpandOutput> {
    return await this.searchIndex.expand(principal, input)
  }
  close() {
    this.counter?.free()
    this.counter = undefined
    this.repositorySnapshots.close()
  }
}

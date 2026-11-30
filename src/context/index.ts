import { workerURL } from "../worker-url.ts"
import { existsSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { Worker } from "node:worker_threads"
import type { TaskRepository } from "../storage.ts"
import type { TaskProposal } from "../task.ts"
import {
  RepositorySnapshotStore,
  type RepositorySnapshotWorker,
  type RepositorySnapshotRequest,
} from "./repository-snapshots.ts"
import { trackedFiles } from "./repo-map.ts"
import { readSource, validSourcePath } from "./source.ts"
import { ContextSourceSearch } from "./search/search.ts"
import type {
  SourceExpandInput,
  SourceExpandOutput,
  SourceSearchInput,
  SourceSearchOutput,
} from "./search/contract.ts"

type Principal = { sessionID: string; agent: string; signal?: AbortSignal }
type Permission = (path: string, principal: Principal, workspace: string) => Promise<boolean>
type Compressed = { files: { path: string; content: string }[]; denied: string[] }

/** Prompt budget for the named files' source context; paths past it are listed, not dropped. */
const sourceContextTokens = 24_000
const matchesPath = (pattern: string, path: string) =>
  new Bun.Glob(pattern).match(path) || path.startsWith(`${pattern.replace(/\/$/, "")}/`)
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
  constructor(
    readonly root: string,
    readonly cacheDirectory: string,
    repository: TaskRepository,
    readonly allow: Permission,
    repositoryWorker?: RepositorySnapshotWorker,
  ) {
    this.root = realpathSync(root)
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
  private async countTokens(text: string): Promise<number> {
    return (await this.tokenizer()).countTokens(text)
  }

  /**
   * The source the task names (referenced paths and line ranges, else its write scope), read from
   * the checkout now: compressed outlines for code, full text otherwise or with line ranges.
   */
  async taskContext(principal: Principal, proposal: TaskProposal, findings: string[] = []) {
    const references = new Map<string, { start: number; end: number }[]>()
    for (const text of [
      ...proposal.context.map((ref) => ref.reference),
      proposal.guidance ?? "",
      ...findings,
    ]) {
      for (const match of text.matchAll(
        /((?:[a-zA-Z0-9_.@-]+\/)*[a-zA-Z0-9_.@-]+\.[a-zA-Z][a-zA-Z0-9]*)(?::(\d+)(?:-(\d+))?)?/g,
      )) {
        const path = match[1]!
        if (!validSourcePath(path) || !existsSync(join(this.root, path))) continue
        const ranges = references.get(path) ?? []
        if (match[2]) {
          const start = Number(match[2]),
            end = Number(match[3] ?? match[2])
          if (start > 0 && end >= start) ranges.push({ start, end })
        }
        references.set(path, ranges)
      }
    }
    const candidates = references.size
      ? [...references.keys()].sort()
      : (await trackedFiles(this.root)).filter(
          (path) =>
            validSourcePath(path) && proposal.writeScope.some((scope) => matchesPath(scope, path)),
        )
    const sources: { path: string; content: string }[] = []
    for (const path of candidates) {
      principal.signal?.throwIfAborted()
      if (!(await this.allow(path, principal, this.root))) continue
      try {
        sources.push({ path, content: await readSource(this.root, path) })
      } catch {
        // Unreadable, binary, oversized or changing files are not named as context.
      }
    }
    const outlines = new Map<string, string>()
    if (sources.length) {
      const packed = await compress(this.root, sources, principal.signal)
      for (const file of packed.files) outlines.set(file.path, file.content)
    }
    const counter = await this.tokenizer()
    const deferred: string[] = []
    const entries: { path: string; level: "full" | "outline"; text: string }[] = []
    let tokens = 0
    for (const file of sources) {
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
      const cost = counter.countTokens(file.path + text)
      if (tokens + cost > sourceContextTokens) {
        deferred.push(file.path)
        continue
      }
      tokens += cost
      entries.push({ path: file.path, level: outline ? "outline" : "full", text })
    }
    return { workspace: this.root, tokens, entries, deferred }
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

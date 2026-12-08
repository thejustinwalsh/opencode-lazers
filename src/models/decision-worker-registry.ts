import { moduleGeneration } from "../core/generation.ts"
import { DecisionProjectionOwner } from "./decision-projection.ts"
import { createThreadedDecisionWorker } from "./decision-worker-client.ts"
import type {
  ThreadedDecisionWorker,
  ThreadedDecisionWorkerOptions,
} from "./decision-worker-client.ts"
import type { ModelDecisionReader } from "./decision-contract.ts"
import type { BenchmarkRoute } from "./benchmark-baseline.ts"
import type { DecisionViewRequest } from "./decision-view-build.ts"
import { DecisionViews } from "./decision-views.ts"
import { CandidateBuilds } from "./candidate-builds.ts"

/**
 * The decision worker of a database, one per process and code generation. OpenCode loads about
 * forty plugin copies into one process, each with its own module scope, so the registry lives on
 * globalThis (like core/registry.ts) and holds plain data and closures only. Every location
 * registers a price-input provider for its project. The last release closes the thread.
 */
/** A late read after release keeps its worker this long without further calls. */
const REVIVE_IDLE_MS = 30_000

const registryKey = Symbol.for("lazers.models.decisionWorker.v1")

type Entry = {
  key: string
  worker: ThreadedDecisionWorker
  providers: Array<{
    projectDirectory: string
    read: ThreadedDecisionWorkerOptions["readPriceInputs"]
  }>
  refs: number
  /** Folds the decision projections on the write connection; the worker only reads them. */
  owner: DecisionProjectionOwner
  /** Projects whose default snapshot this process has already built in the background. */
  prewarmed: Set<string>
  /** The stored decision views of this database; the main thread writes them. */
  views: DecisionViews
  /** The candidate projection's writes; the worker builds. */
  candidates: CandidateBuilds
  /** Per project, the locations that read its routed models (host settings); newest answers. */
  routed: Map<string, RoutedProvider[]>
}
type RoutedProvider = (taskID: string | null, signal?: AbortSignal) => Promise<BenchmarkRoute[]>
type Registry = { version: 1; entries: Map<string, Entry> }

const host = globalThis as typeof globalThis & { [registryKey]?: Registry }
const registry = (): Registry => {
  const existing = host[registryKey]
  if (existing?.version === 1) return existing
  return (host[registryKey] ??= { version: 1, entries: new Map() })
}

export type DecisionWorkerLease = {
  reader(projectDirectory: string): ModelDecisionReader
  /** True once per process, code generation and project: the caller builds the first snapshot. */
  claimPrewarm(projectDirectory: string): boolean
  /** The stored view of `request` in `projectDirectory`, created when missing; it builds now. */
  openView(projectDirectory: string, request: DecisionViewRequest): number
  /** This process serves the project's candidates: build them now and on every snapshot change. */
  ensureCandidates(projectDirectory: string): void
  /** A stream that opened a view no longer holds it. */
  releaseView(viewID: number): void
  /** This location answers a project's routed models for its views until release. */
  provideRouted(projectDirectory: string, provider: RoutedProvider): void
  /** Drops this location's reference; the last release closes the worker. Idempotent. */
  release(): void
}

export function acquireDecisionWorker(
  options: ThreadedDecisionWorkerOptions & { projectDirectory: string },
): DecisionWorkerLease {
  const entries = registry().entries
  const key = `${moduleGeneration()}\u0000${options.path}\u0000${options.workerURL?.href ?? ""}`
  let entry = entries.get(key)
  if (!entry) {
    const providers: Entry["providers"] = []
    const routed: Entry["routed"] = new Map()
    const worker = createThreadedDecisionWorker({
      ...options,
      async readPriceInputs(signal, projectDirectory) {
        let failure: unknown
        for (let index = providers.length - 1; index >= 0; index--) {
          const provider = providers[index]!
          if (provider.projectDirectory !== projectDirectory) continue
          try {
            return await provider.read(signal, projectDirectory)
          } catch (error) {
            signal?.throwIfAborted()
            failure = error
          }
        }
        throw failure ?? new Error("No location can read price inputs")
      },
    })
    const created: Entry = {
      key,
      providers,
      refs: 0,
      prewarmed: new Set(),
      owner: new DecisionProjectionOwner(options.path),
      worker,
      routed,
      candidates: new CandidateBuilds(options.path, worker),
      views: new DecisionViews(options.path, worker, async (project, taskID, signal) => {
        const list = routed.get(project) ?? []
        let failure: unknown
        for (let index = list.length - 1; index >= 0; index--) {
          try {
            return await list[index]!(taskID, signal)
          } catch (error) {
            signal?.throwIfAborted()
            failure = error
          }
        }
        throw failure ?? new Error("No location can read the routed models")
      }),
    }
    entries.set(key, created)
    entry = created
  }
  const current = entry
  current.refs++
  const priceProvider = {
    projectDirectory: options.projectDirectory,
    read: options.readPriceInputs,
  }
  current.providers.push(priceProvider)
  let released = false
  const provided: Array<[string, RoutedProvider]> = []
  let revived: DecisionWorkerLease | undefined
  let reviveTimer: ReturnType<typeof setTimeout> | undefined
  /**
   * A call after the registering scope closed (a cancelled or finished registration) still gets an
   * answer: it takes a fresh lease that lapses after REVIVE_IDLE_MS without calls, so a late read
   * never fails and never keeps a worker alive.
   */
  const revive = () => {
    revived ??= acquireDecisionWorker(options)
    clearTimeout(reviveTimer)
    reviveTimer = setTimeout(() => {
      revived?.release()
      revived = undefined
    }, REVIVE_IDLE_MS)
    reviveTimer.unref()
    return revived
  }
  return {
    reader: (projectDirectory) => {
      const target = () => {
        if (released) return revive().reader(projectDirectory)
        current.owner.touch(projectDirectory)
        return current.worker.reader(projectDirectory)
      }
      return {
        overview: (input, opts) => target().overview(input, opts),
        rows: (input, opts) => target().rows(input, opts),
      }
    },
    openView(projectDirectory, request) {
      const viewID = current.views.open(projectDirectory, request)
      try {
        current.owner.touch(projectDirectory)
      } catch (error) {
        current.views.release(viewID)
        throw error
      }
      return viewID
    },
    ensureCandidates(projectDirectory) {
      current.candidates.ensure(projectDirectory)
    },
    releaseView(viewID) {
      current.views.release(viewID)
    },
    provideRouted(projectDirectory, provider) {
      const list = current.routed.get(projectDirectory) ?? []
      list.push(provider)
      current.routed.set(projectDirectory, list)
      provided.push([projectDirectory, provider])
    },
    claimPrewarm(projectDirectory) {
      if (current.prewarmed.has(projectDirectory)) return false
      current.prewarmed.add(projectDirectory)
      return true
    },
    release() {
      if (released) return
      released = true
      const at = current.providers.indexOf(priceProvider)
      if (at >= 0) current.providers.splice(at, 1)
      for (const [project, provider] of provided) {
        const list = current.routed.get(project) ?? []
        const index = list.indexOf(provider)
        if (index >= 0) list.splice(index, 1)
        if (!list.length) current.routed.delete(project)
      }
      if (--current.refs > 0) return
      if (entries.get(current.key) === current) entries.delete(current.key)
      current.views.close()
      current.candidates.close()
      current.worker.close()
      current.owner.close()
    },
  }
}

/** Diagnostic: live decision workers, their lease counts and registered providers. */
export function decisionWorkerSnapshot() {
  return [...registry().entries.values()].map((entry) => ({
    key: entry.key,
    refs: entry.refs,
    providers: entry.providers.length,
  }))
}

import { CapabilityHub } from "./capabilities.ts"
import { realpathSync } from "node:fs"
import { resolve } from "node:path"

/**
 * Process-wide, refcounted core registry. OpenCode loads every location with a fresh
 * module copy, so the registry lives on globalThis and stores only plain data and
 * closures: nothing here relies on class identity across copies.
 */
const registryKey = Symbol.for("lazers.core.v1")

type Entry = {
  key: string
  projectDirectory: string
  databasePath?: string
  refs: number
  value: unknown
  hub: CapabilityHub<object>
  dispose(): Promise<void> | void
}
type Registry = {
  version: 1
  entries: Map<string, Entry>
  listeners: Set<(databasePath?: string) => void>
}

const host = globalThis as typeof globalThis & { [registryKey]?: Registry }

const canonical = (path: string) => {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

function registry(): Registry {
  const existing = host[registryKey]
  if (existing?.version === 1) {
    existing.listeners ??= new Set()
    return existing
  }
  return (host[registryKey] ??= { version: 1, entries: new Map(), listeners: new Set() })
}

const notify = (databasePath?: string) => {
  for (const listener of registry().listeners)
    try {
      listener(databasePath)
    } catch {
      // A registry observer cannot break a project-core lifecycle transition.
    }
}

export function subscribeCoreRegistry(listener: (databasePath?: string) => void) {
  registry().listeners.add(listener)
  return () => registry().listeners.delete(listener)
}

export type CoreHandle<C, X extends object> = {
  readonly key: string
  readonly core: C
  readonly hub: CapabilityHub<X>
  /** Drops this location's reference; the last release disposes the core. Idempotent. */
  release(): Promise<void>
}

export type CoreSpec<C, X extends object> = {
  key: string
  /** Canonical project root: the preferred native-capability location. */
  projectDirectory: string
  /** Shared plugin datastore; used to avoid resolving a same-path core from another database. */
  databasePath?: string
  /** This location's directory and context, registered as a capability provider. */
  directory: string
  ctx: X
  create(hub: CapabilityHub<X>): { core: C; dispose(): Promise<void> | void }
}

export function acquireCore<C, X extends object>(spec: CoreSpec<C, X>): CoreHandle<C, X> {
  const entries = registry().entries
  let entry = entries.get(spec.key)
  if (!entry) {
    const hub = new CapabilityHub<X>(spec.key, spec.projectDirectory)
    // The creating location serves native calls made during construction.
    const unregister = hub.register(spec.directory, spec.ctx)
    try {
      const created = spec.create(hub)
      entry = {
        key: spec.key,
        projectDirectory: spec.projectDirectory,
        ...(spec.databasePath ? { databasePath: canonical(spec.databasePath) } : {}),
        refs: 0,
        value: created.core,
        hub,
        dispose: created.dispose,
      }
    } finally {
      unregister()
    }
    entries.set(spec.key, entry)
    notify(entry.databasePath)
  }
  const current = entry
  current.refs++
  const unregister = (current.hub as CapabilityHub<X>).register(spec.directory, spec.ctx)
  notify(current.databasePath)
  let released: Promise<void> | undefined
  return {
    key: spec.key,
    core: current.value as C,
    hub: current.hub as CapabilityHub<X>,
    release: () =>
      (released ??= (async () => {
        unregister()
        if (--current.refs > 0) {
          notify(current.databasePath)
          return
        }
        if (entries.get(current.key) === current) entries.delete(current.key)
        notify(current.databasePath)
        await current.dispose()
      })()),
  }
}

/** Diagnostic: live core keys, reference counts and live capability providers. */
export function coreSnapshot() {
  return [...registry().entries.values()].map((entry) => ({
    key: entry.key,
    refs: entry.refs,
    providers: entry.hub.size,
  }))
}

/** Canonical project roots that have a live core in this process. */
export function loadedProjectDirectories(databasePath?: string): string[] {
  const expectedDatabase = databasePath === undefined ? undefined : canonical(databasePath)
  return [...registry().entries.values()]
    .filter(
      (entry) =>
        entry.hub.size > 0 &&
        typeof entry.projectDirectory === "string" &&
        (expectedDatabase === undefined || entry.databasePath === expectedDatabase),
    )
    .map((entry) => entry.projectDirectory)
}

/** Live canonical contexts in this datastore, excluding cores served only by linked checkouts. */
export function canonicalProjectContexts<X extends object>(
  databasePath: string,
  matches: (directory: string) => boolean,
) {
  const database = canonical(databasePath)
  const contexts: X[] = []
  for (const entry of registry().entries.values()) {
    const path = entry.projectDirectory
    const hub = entry.hub as CapabilityHub<X>
    if (
      entry.databasePath === database &&
      hub.providerDirectories?.().includes(path) &&
      matches(path)
    )
      contexts.push(hub.contextAt(path))
  }
  return contexts
}

/** Canonical live plugin locations, distinct from the project roots they share a core under. */
export function loadedProjectProviderDirectories(databasePath?: string): string[] {
  const expectedDatabase = databasePath === undefined ? undefined : canonical(databasePath)
  return (
    [...registry().entries.values()]
      .filter(
        (entry) =>
          entry.hub.size > 0 &&
          (expectedDatabase === undefined || entry.databasePath === expectedDatabase),
      )
      // A prior plugin generation may still own a live core until its last location unloads.
      // Such hubs cannot certify exact providers, so omit them rather than claim their root is live.
      .flatMap((entry) => entry.hub.providerDirectories?.() ?? [])
  )
}

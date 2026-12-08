import { waitForWriteLock } from "../storage.ts"

/**
 * How a stream's `authorize` reaches the decision views of its project without importing the
 * Models server: `registerModelsServer` registers an opener per project directory, and the Models
 * sources (`src/streams/sources/models.ts`, also loaded in reader workers) call it. It holds
 * closures only, on globalThis because every plugin copy has its own module scope.
 */
type Opener = {
  /** A pooled operator lease can only be opened by a producer of this datastore. */
  datastoreID?: string
  /** An opener's admission retry budget; tests can keep contention checks short. */
  admissionDeadlineMs?: number
  open(request: unknown): number
  release(viewID: number): void
  /** Read the agents' host routes again and store what changed (asynchronous, never awaited). */
  refreshHostAgents?(agentID?: string): void
  refreshPricePolicy?(): Promise<void>
}
const key = Symbol.for("lazers.models.decisionViewOpeners.v1")
const ADMISSION_DEADLINE_MS = 5_000
const host = globalThis as typeof globalThis & { [key]?: Map<string, Opener[]> }
const openers = (): Map<string, Opener[]> => (host[key] ??= new Map())

/** Register `open` for a project; the newest live registration answers. Returns the release. */
export function registerDecisionViewOpener(projectDirectory: string, open: Opener) {
  const list = openers().get(projectDirectory) ?? []
  list.push(open)
  openers().set(projectDirectory, list)
  return () => {
    const at = list.indexOf(open)
    if (at >= 0) list.splice(at, 1)
    if (!list.length && openers().get(projectDirectory) === list) openers().delete(projectDirectory)
  }
}

/**
 * The stored view of `request` in this project, created when missing and its read recorded: a
 * point write on the main thread. The opener validates the request and starts its build.
 */
function findOpener(projectDirectory: string, datastoreID?: string) {
  const list = openers().get(projectDirectory)
  return datastoreID === undefined
    ? list?.at(-1)
    : list?.findLast((opener) => opener.datastoreID === datastoreID)
}

export function openDecisionViewFor(
  projectDirectory: string,
  request: unknown,
  datastoreID?: string,
  assertOpenCurrent?: () => void,
): Promise<{ viewID: number; release(): void }> {
  const opener = findOpener(projectDirectory, datastoreID)
  if (!opener) throw new Error("Models scope is unavailable")
  return waitForWriteLock(
    () => {
      assertOpenCurrent?.()
      if (findOpener(projectDirectory, datastoreID) !== opener)
        throw new Error("Models scope is unavailable; reopen the stream")
      const viewID = opener.open(request)
      return { viewID, release: () => opener.release(viewID) }
    },
    { deadlineMs: opener.admissionDeadlineMs ?? ADMISSION_DEADLINE_MS },
  )
}

/**
 * An assignments stream opened: the host's agent routes are read again in the background, as the
 * replaced `settings` read did on every open, and a changed route reaches the stream as a write.
 */
export function refreshHostAgentsFor(
  projectDirectory: string,
  agentID?: string,
  datastoreID?: string,
) {
  findOpener(projectDirectory, datastoreID)?.refreshHostAgents?.(agentID)
}

/** Refresh an exact live operator checkout's stored policy without booting a location. */
export function refreshOperatorPricePolicy(projectDirectory: string, datastoreID: string) {
  return findOpener(projectDirectory, datastoreID)?.refreshPricePolicy?.()
}

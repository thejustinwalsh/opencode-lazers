import { processShared } from "../core/process-shared.ts"

type Lookup = (sessionIDs: readonly string[]) => boolean

/** Per OpenCode project id: whether any of these sessions is a run's of one of its Automata. */
const lookups = () => processShared("automata-callers.v1", () => new Map<string, Lookup>())

/**
 * A run in a folder of its own is placed in that folder's OpenCode project, while its panels read the
 * Automata's project. The project's core answers for such a session from its links, so a claim in a
 * session's metadata admits nothing.
 */
export function admitAutomataCallers(projectID: string, lookup: Lookup): () => void {
  const all = lookups()
  all.set(projectID, lookup)
  return () => {
    if (all.get(projectID) === lookup) all.delete(projectID)
  }
}

export const isAutomataCaller = (projectID: string, sessionIDs: readonly string[]): boolean =>
  lookups().get(projectID)?.(sessionIDs) ?? false

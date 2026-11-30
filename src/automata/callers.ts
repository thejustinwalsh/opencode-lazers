import { processShared } from "../core/process-shared.ts"

type Lookup = (sessionIDs: readonly string[]) => boolean

/** Per OpenCode project id, which clones of one repository share: each live core's answer. */
const lookups = () => processShared("automata-callers.v2", () => new Map<string, Set<Lookup>>())

/**
 * A run in a folder of its own is placed in that folder's OpenCode project, while its panels read the
 * Automata's project. The project's core answers for such a session from its links, so a claim in a
 * session's metadata admits nothing.
 */
export function admitAutomataCallers(projectID: string, lookup: Lookup): () => void {
  const all = lookups()
  const held = all.get(projectID) ?? new Set()
  all.set(projectID, held.add(lookup))
  return () => {
    held.delete(lookup)
    if (held.size === 0 && all.get(projectID) === held) all.delete(projectID)
  }
}

export const isAutomataCaller = (projectID: string, sessionIDs: readonly string[]): boolean =>
  [...(lookups().get(projectID) ?? [])].some((lookup) => lookup(sessionIDs))

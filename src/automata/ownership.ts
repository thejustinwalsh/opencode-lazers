import type { TaskRepository } from "../storage.ts"

/** Which of these sessions another LAZERS authority owns. */
export type DelegatedSessions = (ids: readonly string[]) => ReadonlySet<string>

/**
 * Sessions LAZERS itself delegates: task workers, planning reviewers, integration Auditors and
 * Architect continuations. Their native parent is an Architect's session, often an Automata run's,
 * but their own table drives, stops and reports them. A run never counts, stops or awaits one.
 */
export function delegatedSessions(repository: Pick<TaskRepository, "read">): DelegatedSessions {
  return (ids) => {
    if (ids.length === 0) return new Set()
    return repository.read((db) => {
      const owned = db.query<{ id: string }, [string]>(
        `SELECT j.value AS id FROM json_each(?1) j
         WHERE EXISTS(SELECT 1 FROM runner_attempts a WHERE a.session_id=j.value)
            OR EXISTS(SELECT 1 FROM planning_runs p WHERE p.session_id=j.value)
            OR EXISTS(SELECT 1 FROM runner_integration_reviews i WHERE i.session_id=j.value)
            OR EXISTS(SELECT 1 FROM runner_continuations c WHERE c.session_id=j.value)
            OR EXISTS(SELECT 1 FROM runner_architect_renewals w WHERE w.successor_session_id=j.value)
            OR EXISTS(SELECT 1 FROM runner_plans o WHERE o.owner=j.value)
         LIMIT ${ids.length}`,
      )
      return new Set(owned.all(JSON.stringify(ids)).map(({ id }) => id))
    })
  }
}

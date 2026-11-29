export type RunnerDispatchResult = "admitted" | "waiting" | "stale" | undefined

/**
 * Retry queue waiters once, in candidate order, when concurrent preparation lets a peer reach
 * durable admission first. Capacity-blocked work waits for the normal release/settings wake.
 */
export async function dispatchSelectedRunnerCandidates<T>(
  candidates: readonly T[],
  dispatch: (candidate: T) => Promise<RunnerDispatchResult>,
) {
  const results = await Promise.all(candidates.map(dispatch))
  if (!results.includes("admitted")) return

  for (let index = 0; index < results.length; index++)
    if (results[index] === "waiting") await dispatch(candidates[index]!)
}

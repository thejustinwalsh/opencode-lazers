export type RunnerDispatchResult = "admitted" | "waiting" | "stale" | undefined

/** A candidate's place in admission order: wait for `ready`, admit, then call `done`. */
export type AdmissionTurn = { readonly ready: Promise<unknown>; done(): void }

/**
 * Candidates prepare and start their workers concurrently, and are admitted in candidate order. A
 * candidate that ends without reaching admission gives up its turn. Queue waiters are retried once,
 * in candidate order, when a peer was admitted; capacity-blocked work waits for the normal
 * release/settings wake.
 */
export async function dispatchSelectedRunnerCandidates<T>(
  candidates: readonly T[],
  dispatch: (candidate: T, turn?: AdmissionTurn) => Promise<RunnerDispatchResult>,
) {
  const turns = candidates.map(() => Promise.withResolvers<void>())
  const passed = candidates.map(() => false)
  let next = 0
  const pass = (index: number) => {
    passed[index] = true
    while (passed[next]) next++
    turns[next]?.resolve()
  }
  turns[0]?.resolve()
  const results = await Promise.all(
    candidates.map((candidate, index) =>
      dispatch(candidate, {
        ready: turns[index]!.promise,
        done: () => pass(index),
      }).finally(() => pass(index)),
    ),
  )
  if (!results.includes("admitted")) return

  for (let index = 0; index < results.length; index++)
    if (results[index] === "waiting") await dispatch(candidates[index]!)
}

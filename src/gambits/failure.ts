import type { GambitHost } from "./host.ts"
import type { GambitRun } from "./store.ts"

/** Reconcile a rejected native effect before releasing admission. A failed read
 * is not absence, and an admitted/settled input must retain its original run.
 */
export async function builderEffectRejected(host: GambitHost, run: GambitRun) {
  try {
    const observed = await host.observe(run.sessionID, run.messageID)
    return (
      !observed.found || observed.inputState === "missing" || observed.inputState === "superseded"
    )
  } catch {
    return false
  }
}

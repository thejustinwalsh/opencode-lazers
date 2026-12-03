import type { TaskRuntime } from "../runtime.ts"
import type { EffectRow } from "../store.ts"
import { heldAdoptionAfterLanding } from "./adoption-workspace.ts"

type HeldAdoptionRevalidation = {
  mode: "integration" | "cancellation"
  planID: string
  source: EffectRow
  workspace: string
  store: TaskRuntime["store"]
  isCurrent: () => boolean
  readStatus: () => Promise<string>
  readHead: () => Promise<string>
  assertHeadContained: (head: string) => Promise<void>
}

/** Recheck the held candidate only after the final native-idle observation. */
export async function revalidateHeldAdoptionAfterNativeObservation(
  input: HeldAdoptionRevalidation,
): Promise<"stop" | "ready"> {
  if (
    !heldAdoptionAfterLanding({
      mode: input.mode,
      planID: input.planID,
      source: input.source,
      store: input.store,
    })
  )
    return "ready"
  if (!input.isCurrent()) return "stop"
  if (await input.readStatus())
    throw new Error(`Owned worktree became dirty before removal; preserve ${input.workspace}`)
  if (!input.isCurrent()) return "stop"
  const head = await input.readHead()
  if (!input.isCurrent()) return "stop"
  await input.assertHeadContained(head)
  return input.isCurrent() ? "ready" : "stop"
}

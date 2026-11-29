import type { CommandContext } from "../runtime-helpers.ts"
import { classifyChanges, type ScopeModel } from "../scope.ts"
import type { PlanRow, RunnerStore } from "../store.ts"
import { narrowingProblem } from "./model.ts"
import { workspaceChanges } from "./workspace.ts"
import { samePhysicalWorkspace } from "../workspace-location.ts"

const ACTIVE = ["preparing", "running", "verifying"]
const PATH_LIMIT = 20

/** What a narrowing records, once the command proved it safe. */
export type NarrowingDecision = {
  writeScope: string[]
  removals: string[]
  baseline: string[]
  reservation: string[]
}

/**
 * Proves an `amend-scope` with `scopeReplacement` safe, or throws with the actionable reason.
 * The task is unstarted, or every attempt of it that ran is active in an isolated worktree with
 * every committed and working change already covered by the replacement edit scope or the
 * retained create scope. Nothing is deleted or discarded; uncovered work refuses the command.
 * Returns undefined when the replacement equals the edit scope in force (ownership still checked).
 */
export function proveNarrowing(
  store: RunnerStore,
  ctx: CommandContext,
  plan: PlanRow,
  taskID: string,
  replacement: readonly string[],
): NarrowingDecision | undefined {
  const previous = store.effectiveScope(taskID)
  const writeScope = [...new Set(replacement)]
  const problem = narrowingProblem(writeScope, previous.edit)
  if (problem) throw new Error(problem)
  if (store.activeAdoptions().some((adoption) => adoption.task_id === taskID))
    throw new Error("Scope narrowing is refused while a descendant adoption owns the task")
  const attempts = store.attempts(plan.id).filter((attempt) => attempt.task_id === taskID)
  const active = attempts.filter((attempt) => ACTIVE.includes(attempt.state))
  if (attempts.length && !active.length)
    throw new Error(
      "Scope narrowing requires an unstarted task or its active isolated attempt; stopped work keeps its scope",
    )
  // The shared checkout by recorded mode or by physical location (aliases and symlinks resolve;
  // an unreadable location counts as shared). Both the canonical checkout and the saved plan
  // home remain user-owned shared locations, never isolated worker resources.
  if (
    active.length &&
    (JSON.parse(plan.body).workspaceMode === "shared" ||
      active.some(
        (attempt) =>
          samePhysicalWorkspace(attempt.workspace, store.repository.projectDirectory) ||
          samePhysicalWorkspace(attempt.workspace, store.planWorkspaceDirectory(plan.id)),
      ))
  )
    throw new Error("Scope narrowing is refused for work in the shared checkout")
  if (
    writeScope.length === previous.edit.length &&
    writeScope.every((pattern) => previous.edit.includes(pattern))
  )
    return undefined
  // Amended patterns kept by the replacement stay amended (and keep what they released); every
  // other replacement pattern counts as authored, so naming a protected path releases nothing.
  const amended = new Set(previous.amended ?? [])
  const baseline = writeScope.filter((pattern) => !amended.has(pattern))
  const narrowed: ScopeModel = {
    edit: writeScope,
    amended: writeScope.filter((pattern) => amended.has(pattern)),
    create: previous.create,
    protected: previous.protected,
    released: (previous.released ?? []).filter((path) => writeScope.includes(path)),
    strict: true,
  }
  for (const attempt of active) {
    const uncovered = classifyChanges(
      workspaceChanges(ctx.obs, attempt.workspace, attempt.base_commit),
      narrowed,
    ).filter((change) => change.class !== "in-scope" && change.class !== "expected-new")
    if (uncovered.length)
      throw new Error(
        `Scope narrowing would leave current work of attempt ${attempt.id} unauthorized; cover these paths in scopeReplacement (nothing was changed or discarded): ${JSON.stringify(uncovered.slice(0, PATH_LIMIT).map((change) => `${change.path} (${change.class === "protected" ? "protected" : change.status})`))}${uncovered.length > PATH_LIMIT ? ` and ${uncovered.length - PATH_LIMIT} more` : ""}`,
      )
  }
  return {
    writeScope,
    removals: previous.edit.filter((pattern) => !writeScope.includes(pattern)),
    baseline,
    reservation: store.effectiveReservationScope(taskID),
  }
}

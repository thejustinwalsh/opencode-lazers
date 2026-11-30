import type { ScopeModel } from "../scope.ts"

/** Complete current scope, including exact protected releases, from the shared enforcement model. */
export function currentScopeInstruction(
  taskID: string,
  attemptID: string,
  scope: ScopeModel,
): string {
  return `Current execution scope for task ${taskID}, revision 1, attempt ${attemptID}. The immutable specification is unchanged.
Authorized cumulative write scope: ${JSON.stringify(scope.edit)}
Expected create paths: ${JSON.stringify(scope.create)}
Protected patterns: ${JSON.stringify(scope.protected)}
Exact protected-path exceptions: ${JSON.stringify(scope.released ?? [])}
${scope.strict ? "This narrowed scope replaces the original write scope; nothing beside the write and create paths is implied." : "New files beside scoped files are permitted; changes to existing files outside scope require Architect review."}
This entry replaces every earlier LAZERS scope instruction for this attempt. All original acceptance and verification requirements still apply.`
}

/** The worker-facing text of a narrowed scope instruction; it replaces every earlier one. */
export function narrowedInstruction(
  taskID: string,
  attemptID: string,
  writeScope: readonly string[],
  removals: readonly string[],
  reason: string,
): string {
  return `Architect-narrowed execution scope for task ${taskID}, revision 1, attempt ${attemptID}. The immutable specification is unchanged.\nAuthorized write scope now (replaces the previous write scope and every earlier LAZERS scope instruction for this attempt): ${JSON.stringify(writeScope)}${removals.length ? `\nNo longer authorized: ${JSON.stringify(removals)}` : ""}\nExpected new files and folders (create) and protected paths are unchanged. Nothing beside these paths is implied: edit or add only inside this write scope or the create paths, and ask the Architect to widen it (amend-scope scopeAdditions) before touching anything else.\nReason: ${reason}\nContinue in this same assigned workspace with your current changes. All original acceptance and verification requirements still apply.`
}

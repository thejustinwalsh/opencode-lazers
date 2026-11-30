import { TaskProposalSchema } from "../task.ts"
import type { TaskDetail } from "./contract.ts"
import { effectiveScopeModel, type ScopeAmendmentRecord } from "../runner/scope-narrowing/model.ts"
import { patternMatches } from "../runner/scope.ts"

export const section = (name: string, items: string[]) =>
  items.length ? `\n\n## ${name}\n${items.map((item) => `- ${item}`).join("\n")}` : ""

function scopeAmendment(payload: string | undefined): ScopeAmendmentRecord | undefined {
  if (payload === undefined) return undefined
  try {
    const parsed = JSON.parse(payload)
    return {
      writeScope: TaskProposalSchema.shape.writeScope.parse(parsed.writeScope),
      ...(parsed.baseline === undefined
        ? {}
        : { baseline: TaskProposalSchema.shape.writeScope.parse(parsed.baseline) }),
    }
  } catch {
    // Malformed historical metadata must not invent an execution authorization.
    return undefined
  }
}

/** Render the enforcing scope model, never the immutable specification alone. */
export function scopeInstructions(detail: Extract<TaskDetail, { status: "found" }>): string {
  const proposal = detail.task.proposal
  const amendment = detail.activity?.findLast((event) => event.event === "SCOPE_AMENDED")
  const scope = effectiveScopeModel(
    {
      writeScope: proposal.writeScope,
      createScope: proposal.createScope ?? [],
      protectedScope: proposal.protectedScope ?? [],
    },
    scopeAmendment(amendment?.payload),
  )
  const released = (scope.released ?? []).filter((path) =>
    scope.protected.some((pattern) => patternMatches(pattern, path)),
  )
  const protectedScope = scope.protected.filter((pattern) => !released.includes(pattern))
  const protection = released.length
    ? "Protected paths are off limits except the exact protected-path exceptions listed above."
    : "Protected paths are off limits."
  const narrowed = scope.strict === true
  return (
    section(
      narrowed
        ? "Write scope (narrowed by the Architect; replaces the original write scope; specification unchanged)"
        : "Write scope",
      [...scope.edit],
    ) +
    section(
      "Expected new files and folders (create)",
      (proposal.createScope ?? []).map((entry) => `${entry.path} — ${entry.purpose}`),
    ) +
    section(
      released.length ? "Protected (except the exact paths below)" : "Protected (do not touch)",
      [...protectedScope],
    ) +
    section("Protected-path exceptions (authorized exact paths)", released) +
    (narrowed
      ? `\n\nScope: Only the narrowed write scope and the expected new files and folders above are authorized; nothing beside them is implied. ${protection} Ask the Architect to widen the scope before touching anything else.`
      : proposal.createScope?.length ||
          proposal.protectedScope?.length ||
          proposal.writeScope.length
        ? `\n\nScope: Write scope lists the existing files you may edit. New files beside them, or in the expected folders above, are fine; put new behavior in a well-named new file instead of growing a large one. ${protection} If you must change an existing file outside the write scope, do it only when necessary and say why in one line in your final message.`
        : "")
  )
}

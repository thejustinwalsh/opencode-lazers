/** Recovery instructions for model-facing refusals; never execute or authorize the next step. */
export function toolRecovery(tool: string, input: unknown, invalidInput = false): string {
  const action = record(input)?.action
  const next =
    tool === "lz-plan-command" && action === "integrated"
      ? "Inspect the plan's recorded integration target and its workspace Git branch/head. Complete any remaining review or merge, then call lz-plan-command integrated with the reviewed targetBranch, accepted artifact and reason. For task integration include taskID; for plan settlement omit taskID and integrationAttempts. Do not choose main or another branch by assumption."
      : tool === "lz-plan-command"
        ? "Call lz-inspect-plan for this plan, inspect the reported blocker and available actions, correct its cause, then issue the applicable lz-plan-command. Preserve accepted work and intentional cancellation; do not restart implementation to repair command arguments."
        : invalidInput
          ? `Correct the listed arguments using ${tool}'s usage and call it again. Resolve required values from current task/project data rather than inventing them.`
          : (specificRecovery[tool] ??
            `Inspect ${tool}'s reported cause and current task/project data. Follow its returned next/guidance steps, complete the prerequisite or correct the request, then call the applicable tool. Respect configured permissions and intentional cancellation.`)
  return `Next action: ${next} For tools with request keys, reuse the key and input for an ambiguous delivery; use a new key for a changed request. Do not end with the refusal alone. Architect investigates and completes routine recovery; ask the user only for an unresolved product decision or access you cannot obtain. A worker reports the exact blocker and needed action to Architect through lz-report-progress.`
}

const specificRecovery: Record<string, string> = {
  "lz-enroll-managed-usage":
    "The pinned host API does not support this enrollment path. Do not repeat the same unavailable operation. Read retained data with lz-read-managed-usage; Architect must investigate host support if enrollment is required and ask a native question only for an unresolved product decision.",
  "lz-project-profile":
    "Read lz-project-profile mode guide and the returned profile issues. Resolve project registration through project setup if missing; correct invalid profile fields and retry set. Preserve user-selected checks and audit settings.",
  "lz-fallow-config":
    "Read lz-fallow-config mode guide, resolve the reported configuration issue and retry the requested operation. If the profile intentionally disables auditing, preserve that choice unless the user requested a change.",
  "lz-plan-resolve":
    "Inspect the stored planning record and each refused finding ID/reason. Preserve applied resolutions; correct refused entries against the current revision. Use route architect with an answer and reason for source facts and routine technical choices; conversation citations record prior user answers. For tasked or abandoned plans, use their current tasks or a revised plan.",
  "lz-read-review":
    "Inspect this task's recorded integration and comparison through Changes. Correct the task/source identity and retry; if retained source is missing, investigate recovery rather than substituting unrelated code.",
  "lz-verify-handoff":
    "Read the returned feedback or next step and the authorized request with lz-read-handoff. Correct the draft and retry verification on that request; preserve existing reviews and finalized submissions.",
  "lz-submit-handoff":
    "Read lz-read-handoff for the authorized request and latest review. Resolve the reported draft/review mismatch, then submit the reviewed draft. A replay returns the existing handoff; do not overwrite finalized history or mark the task complete.",
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** Keep JSON results parseable and preserve their original facts for Code Mode consumers. */
export function addToolRecovery(result: { output?: unknown; content?: unknown }, note: string) {
  const extend = (value: unknown): unknown => {
    const body = record(value)
    if (body) return { ...body, nextAction: note }
    if (typeof value !== "string") return value
    try {
      const parsed = record(JSON.parse(value))
      if (parsed) return JSON.stringify({ ...parsed, nextAction: note })
    } catch {
      // Non-JSON prose remains prose; structured outputs remain structured.
    }
    return `${value}\n\n${note}`
  }
  if (result.output !== undefined) result.output = extend(result.output)
  if (Array.isArray(result.content))
    result.content = result.content.map((block: unknown) => {
      const item = record(block)
      return item?.type === "text" ? { ...item, text: extend(item.text) } : block
    })
  else if (result.content !== undefined) result.content = extend(result.content)
  else result.content = [{ type: "text", text: note }]
}

/** Only explicit top-level refusal outcomes, never status words inside source or history data. */
export function refusedToolResult(result: { output?: unknown; content?: unknown }): boolean {
  if (typeof record(result.output)?.nextAction === "string") return false
  if (
    Array.isArray(result.content) &&
    result.content.some((block: unknown) => {
      const item = record(block)
      return (
        item?.type === "text" &&
        typeof item.text === "string" &&
        item.text.startsWith("Next action:")
      )
    })
  )
    return false
  const refused = (value: unknown) => {
    const body = record(value)
    if (!body) return false
    if (typeof body.nextAction === "string" && body.nextAction.trim()) return false
    return (
      [
        "refused",
        "rejected",
        "blocked",
        "held",
        "failed",
        "error",
        "unavailable",
        "invalid",
        "stale",
        "conflict",
        "busy",
        "denied",
      ].includes(String(body.status)) ||
      body.ok === false ||
      (typeof body.refused === "string" && body.refused.length > 0) ||
      (Array.isArray(body.refused) && body.refused.length > 0)
    )
  }
  const textRefused = (text: unknown) => {
    if (typeof text !== "string") return false
    const trimmed = text.trimStart()
    if (trimmed.includes("\n\nNext action:")) return false
    // Some host adapters return a short refusal as prose instead of a JSON object. Keep this
    // deliberately anchored to an explicit result marker; ordinary source or history text must
    // not acquire recovery instructions merely because it contains a status word.
    if (/^(?:refused|rejected|denied|blocked):\s/i.test(trimmed)) return true
    if (!trimmed.startsWith("{")) return false
    try {
      return refused(JSON.parse(trimmed))
    } catch {
      return false
    }
  }
  // Structured output is authoritative; do not parse its duplicate text (potentially source code).
  if (result.output !== undefined) return refused(result.output) || textRefused(result.output)
  if (textRefused(result.content)) return true
  return (
    Array.isArray(result.content) &&
    result.content.some((block: unknown) => {
      const item = record(block)
      return item?.type === "text" && textRefused(item.text)
    })
  )
}

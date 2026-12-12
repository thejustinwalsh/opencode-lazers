/** Supply the next relevant operation; execution remains with the calling agent. */
export function toolRecovery(
  tool: string,
  input: unknown,
  invalidInput = false,
  cause = "",
): string {
  const body = record(input)
  const keyed = typeof body?.requestID === "string" || typeof body?.idempotencyKey === "string"
  if (
    tool === "lz-repo-snapshot" &&
    cause.includes("Repository selection contains no source files")
  )
    return "Next action: Retry lz-repo-snapshot for the same repository and ref with include omitted to discover its paths, then select the relevant paths from that snapshot."
  if (
    keyed &&
    /timeout|timed out|connection reset|failed to fetch|network|ENOTFOUND|ECONNRESET/i.test(cause)
  )
    return `Next action: Retry ${tool} with the same request key and input to recover the existing result after connectivity returns.`
  if (
    invalidInput &&
    !(
      tool === "lz-plan-command" &&
      body?.action === "integrated" &&
      cause.includes("reviewed target branch")
    )
  )
    return `Next action: Correct the listed arguments using ${tool}'s usage and current task/project values, then retry ${tool}.${keyed ? " Use a new request key for changed input." : ""}`
  const next =
    tool === "lz-plan-command" && body?.action === "integrated"
      ? "Read the plan's recorded integration target, complete its remaining review or merge, then call lz-plan-command integrated with targetBranch, accepted artifact and reason. Include taskID for task integration; omit taskID and integrationAttempts for plan settlement."
      : tool === "lz-plan-command"
        ? "Read lz-inspect-plan for this plan, resolve the reported blocker using its available actions, then retry the applicable lz-plan-command."
        : (specificRecovery[tool] ??
          `Resolve the reported cause using the returned guidance and current task/project data, then retry ${tool}.`)
  return `Next action: ${next}`
}

const specificRecovery: Record<string, string> = {
  "lz-repo-snapshot":
    "Correct the reported repository, ref or path selection and retry lz-repo-snapshot.",
  "lz-enroll-managed-usage":
    "Use lz-read-managed-usage to read retained usage. Architect can investigate the host API support needed for enrollment.",
  "lz-project-profile":
    "Read lz-project-profile mode guide and the returned issues. Complete project setup or correct the affected profile fields, then retry set with the user's selected checks and audit settings.",
  "lz-fallow-config":
    "Read lz-fallow-config mode guide, correct the reported configuration issue using the user's audit settings, then retry the requested operation.",
  "lz-plan-resolve":
    "Correct the refused finding entries against the current planning revision. Use route architect with an answer and reason for source facts or routine technical choices; use conversation citations for prior user answers. Continue tasked or abandoned plans through their current tasks or a revised plan.",
  "lz-read-review":
    "Check this task's integration and comparison in Changes, correct the task/source identity, then retry lz-read-review. Recover missing retained source from the task's recorded workspace or integrated commits.",
  "lz-verify-handoff":
    "Read the feedback and lz-read-handoff for this request, correct the draft, then retry lz-verify-handoff.",
  "lz-submit-handoff":
    "Read lz-read-handoff for this request and latest review, resolve the draft/review mismatch, then submit the reviewed draft. Replays return the finalized handoff.",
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
    if (
      [body.nextAction, body.next, record(body.next)?.instruction].some(
        (value) => typeof value === "string" && value.trim(),
      )
    )
      return false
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

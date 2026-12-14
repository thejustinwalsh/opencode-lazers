import type { StackHostCommandResult } from "../runner/stack-watch/host.ts"

// GitHub's attested messages for this mutation, not an ordinary merge error.
const deferredRefusals = new Set(
  [
    "Pull request is in clean status",
    "Pull request Pull request is in clean status",
    "Protected branch rules not configured for this branch",
    "Pull request Protected branch rules not configured for this branch",
    "Auto merge is not allowed for this repository",
    "Pull request Auto merge is not allowed for this repository",
  ].map((message) => `GraphQL: ${message} (enablePullRequestAutoMerge)`),
)

const updateNotice = /^A new release of gh is available: \S+ → \S+$/
const releaseURL = /^https:\/\/github\.com\/cli\/cli\/releases\/tag\/[^\s]+$/
const authWarning =
  /^! (?:Skipped refreshing the token|Could not refresh the token|Could not read the stored token|Refreshed the token|The refresh token) of account /

function wrapperDiagnostics(lines: string[]): boolean {
  for (let index = 0; index < lines.length;) {
    const line = lines[index]
    if (line === "Telemetry payload:") return isLoggedTelemetry(lines.slice(index + 1).join("\n"))
    const next = afterWrapperLine(lines, index)
    if (next === null) return false
    index = next
  }
  return true
}

function afterWrapperLine(lines: string[], index: number): number | null {
  const line = lines[index]
  if (!line || line === "Telemetry payload: none") return index + 1
  if (updateNotice.test(line)) {
    const url = lines[index + 1] === "To upgrade, run: brew upgrade gh" ? index + 2 : index + 1
    return releaseURL.test(lines[url] ?? "") ? url + 1 : null
  }
  if (!authWarning.test(line)) return null
  // gh indents every continuation line of an auth warning.
  let next = index + 1
  while (lines[next]?.startsWith("  ")) next++
  return next
}

function isLoggedTelemetry(text: string): boolean {
  // Logged telemetry with events ends stderr with a JSON object.
  try {
    const payload: unknown = JSON.parse(text)
    return payload !== null && typeof payload === "object" && !Array.isArray(payload)
  } catch {
    return false
  }
}

export function ghMergeOutcome(
  result: StackHostCommandResult,
  pr: string,
  method: "merge" | "squash" | "rebase",
  deferred: boolean,
): "merge" | "deferred" | "refused" | null {
  if (result.stdout) return null
  const [status, ...tail] = result.stderr.split(/\r?\n/)
  // With an explicit strategy and no branch deletion, gh writes the mutation
  // result first. Only recognized wrapper output can follow it. In particular,
  // a second status/error, a no-op or a queue warning is not wrapper output.
  if (!status || !wrapperDiagnostics(tail)) return null
  if (result.code === 1 && deferred && deferredRefusals.has(status)) return "refused"
  if (result.code !== 0) return null
  const verb = { merge: "Merged", rebase: "Rebased and merged", squash: "Squashed and merged" }[
    method
  ]
  if (status.startsWith(`✓ ${verb} pull request ${pr} (`) && status.endsWith(")")) return "merge"
  const via = { merge: "", rebase: " via rebase", squash: " via squash" }[method]
  if (
    deferred &&
    status ===
      `✓ Pull request ${pr} will be automatically merged${via} when all requirements are met`
  )
    return "deferred"
  return null
}

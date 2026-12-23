import type { CodeReviewIntegration } from "../../../../../src/code-review/integrations/contract.ts"

function compactID(id: string) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
    return Array.from(id).slice(0, 25).join("")
  return BigInt(`0x${id.replaceAll("-", "")}`)
    .toString(36)
    .padStart(25, "0")
}

export function integrationLabel(integration: CodeReviewIntegration) {
  const range =
    integration.targetBeforeRevision && integration.targetAfterRevision
      ? ` ${integration.targetBeforeRevision.slice(0, 7)}→${integration.targetAfterRevision.slice(0, 7)}`
      : ""
  const pull = integration.target?.pullRequest?.number
  const prefix = `Landed ${compactID(integration.id)}${pull ? ` PR #${pull}` : ""}`
  return prefix.length + range.length <= 64 ? `${prefix}${range}` : prefix
}

export function integrationOptions(entries: readonly CodeReviewIntegration[], selected?: string) {
  if (!entries.length && !selected) return []
  const options = [
    { value: "", label: "Source comparison (attempt or plan)" },
    ...entries.map((entry) => ({ value: entry.id, label: integrationLabel(entry) })),
  ]
  return selected && !entries.some((entry) => entry.id === selected)
    ? [{ value: selected, label: `Selected ${compactID(selected)}` }, ...options]
    : options
}

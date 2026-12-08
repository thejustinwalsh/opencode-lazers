import { pullRequestAddress } from "../code-review/integrations/pr-identity.ts"

type TaskPullRequestRow = {
  url: unknown
  state: unknown
  draft: unknown
  review: unknown
}

function taskPullRequestPresentation(row: TaskPullRequestRow) {
  if (row.state === "MERGED") return { status: "Merged", color: "merged" }
  if (row.state === "CLOSED") return { status: "Closed", color: "closed" }
  if (row.review === "checkFailed")
    return { status: "Checks failed", color: row.draft === true ? "draft" : "open" }
  if (row.draft === true) return { status: "Draft", color: "draft" }
  if (row.review === "mergeReady") return { status: "Ready to merge", color: "open" }
  if (row.state === "OPEN") return { status: "Open", color: "open" }
  return { status: "Attached", color: "neutral" }
}

export function taskPullRequestLink(row: TaskPullRequestRow) {
  if (typeof row.url !== "string") return
  const address = pullRequestAddress({ url: row.url })
  if (!address) return
  const presentation = taskPullRequestPresentation(row)
  return {
    url: row.url,
    ...presentation,
    label: `Open PR #${address.number} on GitHub · ${presentation.status}`,
  }
}

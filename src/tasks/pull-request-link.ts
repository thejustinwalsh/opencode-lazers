import { pullRequestAddress } from "../code-review/integrations/pr-identity.ts"

type TaskPullRequestRow = {
  url: unknown
  state: unknown
  draft: unknown
  review: unknown
}

function taskPullRequestPresentation(row: TaskPullRequestRow) {
  if (row.state === "MERGED")
    return {
      status: "Merged",
      color: "merged",
      detail: "GitHub reports this pull request as merged.",
    }
  if (row.state === "CLOSED")
    return {
      status: "Closed",
      color: "closed",
      detail: "GitHub reports this pull request as closed without a merge.",
    }
  if (row.review === "checkFailed")
    return {
      status: "Checks failed",
      color: row.draft === true ? "draft" : "open",
      detail: "The latest delivery checks failed; repair is needed before merge.",
    }
  if (row.draft === true)
    return {
      status: "Draft",
      color: "draft",
      detail: "GitHub still marks this pull request as a draft.",
    }
  if (row.review === "mergeReady")
    return {
      status: "Ready to merge",
      color: "open",
      detail: "Review checks report this pull request is ready to merge.",
    }
  if (row.state === "OPEN")
    return {
      status: "Open",
      color: "open",
      detail: "GitHub reports this pull request as open.",
    }
  return {
    status: "Attached",
    color: "neutral",
    detail: "This task is linked to a pull request; its GitHub status is not available.",
  }
}

export function taskPullRequestLink(row: TaskPullRequestRow) {
  if (typeof row.url !== "string") return
  const address = pullRequestAddress({ url: row.url })
  if (!address) return
  const presentation = taskPullRequestPresentation(row)
  return {
    url: row.url,
    number: address.number,
    ...presentation,
    label: `Open PR #${address.number} on GitHub · ${presentation.status}`,
  }
}

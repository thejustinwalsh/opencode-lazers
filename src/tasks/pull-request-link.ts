import { pullRequestAddress } from "../code-review/integrations/pr-identity.ts"

export function taskPullRequestLink(row: {
  url: unknown
  state: unknown
  draft: unknown
  review: unknown
}) {
  if (typeof row.url !== "string") return
  const address = pullRequestAddress({ url: row.url })
  if (!address) return
  const status =
    row.state === "MERGED"
      ? "Merged"
      : row.state === "CLOSED"
        ? "Closed"
        : row.review === "checkFailed"
          ? "Checks failed"
          : row.draft
            ? "Draft"
            : row.review === "mergeReady"
              ? "Ready to merge"
              : row.state === "OPEN"
                ? "Open"
                : "Attached"
  return { url: row.url, status, label: `Open PR #${address.number} on GitHub · ${status}` }
}

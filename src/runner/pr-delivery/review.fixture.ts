import type { GithubReviewFacts } from "./github-review.ts"
import type { PrDeliveryObservation } from "./store.ts"

export const head = (digit: string) => digit.repeat(40)

export function factsFor(
  revision: string,
  overrides: Partial<GithubReviewFacts> = {},
): GithubReviewFacts {
  return {
    head: revision,
    authorLogin: "owner",
    decision: null,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    autoMergeAllowed: true,
    autoMergeEnabled: false,
    requestedUsers: [],
    requestedTeams: [],
    requestedBots: [],
    reviews: [],
    threads: [],
    comments: [],
    checks: [],
    complete: true,
    ...overrides,
  }
}

export function review(id: number, author: string, state: string, revision: string, body = "") {
  return {
    id,
    author,
    authorType: author === "patch-review" ? ("Bot" as const) : ("User" as const),
    state,
    body,
    submittedAt: "2026-12-05T00:00:00Z",
    updatedAt: "2026-12-05T00:00:00Z",
    commit: revision,
  }
}

export function observation(
  revision: string,
  reviewFacts: GithubReviewFacts,
  state: "OPEN" | "MERGED" = "OPEN",
): PrDeliveryObservation {
  return {
    repository: "github.com/acme/review",
    pullRequestNumber: 73,
    pullRequestURL: "https://github.com/acme/review/pull/73",
    branch: "feature/review",
    head: revision,
    base: "main",
    baseRevision: head("b"),
    defaultBranch: "main",
    state,
    draft: false,
    mergedAt: state === "MERGED" ? "2026-12-05T01:00:00Z" : null,
    mergeCommit: state === "MERGED" ? head("e") : null,
    ...(state === "MERGED" && {
      containment: {
        status: "checked" as const,
        contained: true,
        compareStatus: "ahead" as const,
        aheadBy: 1,
        behindBy: 0,
        mergeCommit: head("e"),
        defaultBranch: "main",
        destinationBranch: "main",
      },
    }),
    stackStatus: "standalone",
    authoritative: true,
    review: reviewFacts,
  }
}

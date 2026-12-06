import { z } from "zod"
import type { GithubReview, GithubReviewFacts } from "./github-review.ts"

export const feedbackResponses = z
  .array(
    z.strictObject({
      itemID: z.string().regex(/^(?:comment|review|inline)\/\d+$/),
      outcome: z.enum(["fix", "pass"]),
      replyURL: z
        .url()
        .describe(
          "Permalink to the answer posted on the tracked PR. Answer inline feedback in its own thread.",
        ),
    }),
  )
  .min(1)
  .max(12)

export type FeedbackResponses = z.infer<typeof feedbackResponses>
export type ReviewConversation = Pick<
  GithubReviewFacts,
  "authorLogin" | "reviews" | "threads" | "comments"
> & { viewerLogin?: string | null }

export type FeedbackAcknowledgement = {
  answers: FeedbackResponses
  facts: ReviewConversation
  repository: string
  pr: number
}

export function sameAccount(left: string | null, right: string | null) {
  return !!left && !!right && left.toLowerCase() === right.toLowerCase()
}

export function reviewVersion(review: GithubReview) {
  return (review.updatedAt ?? review.submittedAt ?? review.body) + "/" + review.state
}

export function verifyFeedbackResponses(
  items: Record<string, string>,
  answers: FeedbackResponses,
  facts: ReviewConversation,
) {
  const remaining = new Set(Object.keys(items))
  const threadsToResolve = new Set<string>()
  for (const answer of answers) {
    const { itemID } = answer
    if (!remaining.delete(itemID))
      throw new Error("Unexpected or duplicate feedback item " + itemID)
    const [kind, rawID] = itemID.split("/")
    const id = Number(rawID)
    const thread =
      kind === "inline" ? facts.threads.find((t) => t.comments.some((c) => c.id === id)) : undefined
    const source =
      kind === "review"
        ? facts.reviews.find((r) => r.id === id)
        : (kind === "inline" ? thread?.comments : facts.comments)?.find((c) => c.id === id)
    if (!source || sameAccount(source.author, facts.authorLogin))
      throw new Error("Re-read the current reviewer feedback for " + itemID)
    const version =
      "state" in source ? reviewVersion(source) : (source.updatedAt ?? source.createdAt)
    if (version !== items[itemID])
      throw new Error("The reviewer edited " + itemID + ". Read and answer the updated feedback.")
    const reply = (thread?.comments ?? facts.comments).find((c) => c.url === answer.replyURL)
    const askedAt =
      source.updatedAt ?? ("submittedAt" in source ? source.submittedAt : source.createdAt)
    if (
      !reply?.body.trim() ||
      reply === source ||
      !(
        sameAccount(reply.author, facts.authorLogin) ||
        sameAccount(reply.author, facts.viewerLogin ?? null)
      ) ||
      !askedAt ||
      !(Date.parse(reply.updatedAt ?? reply.createdAt) >= Date.parse(askedAt))
    )
      throw new Error(
        "Provide your published answer to the current " +
          itemID +
          (thread ? " in its own review thread." : " in the PR conversation."),
      )
    if (thread && !thread.resolved) threadsToResolve.add(thread.id)
    if (!thread) {
      const anchor = (kind === "review" ? "pullrequestreview-" : "issuecomment-") + id
      const sourceURL = new URL(reply.url!)
      sourceURL.hash = anchor
      const links = reply.body.match(/https?:\/\/[^\s<>()[\]{}"']+/g) ?? []
      if (!links.some((link) => link.replace(/[.,;:!?]+$/, "") === sourceURL.href))
        throw new Error("Link the PR conversation answer to its source: " + sourceURL.href)
    }
  }
  if (remaining.size)
    throw new Error("Answer each remaining feedback item: " + [...remaining].join(", "))
  return [...threadsToResolve]
}

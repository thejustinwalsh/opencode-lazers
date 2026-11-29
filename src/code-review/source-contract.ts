import { z } from "zod"

export const CODE_REVIEW_CONTRACT_VERSION = 1

export const CodeReviewModeSchema = z.enum(["task", "attempt", "since", "live", "plan"])
export type CodeReviewMode = z.infer<typeof CodeReviewModeSchema>

export const CodeReviewSideSchema = z.enum(["base", "head", "staged", "unstaged", "untracked"])
export type CodeReviewSide = z.infer<typeof CodeReviewSideSchema>

export const CodeReviewRevisionSchema = z
  .string()
  .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64}|sha256:[0-9a-f]{64})$/)
export const CodeReviewRelativePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (path) =>
      !path.startsWith("/") &&
      !path.includes("\\") &&
      !path.includes("\0") &&
      path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
    "Source paths must be normalized project-relative paths",
  )

export const CodeReviewSourceIdentitySchema = z.strictObject({
  version: z.literal(CODE_REVIEW_CONTRACT_VERSION),
  projectID: z.string().min(1).max(256),
  taskID: z.uuid(),
  planID: z.uuid().nullable(),
  attemptID: z.uuid().nullable(),
  comparisonID: z.string().regex(/^[0-9a-f]{64}$/),
  mode: CodeReviewModeSchema,
  side: CodeReviewSideSchema,
  path: CodeReviewRelativePathSchema,
  revision: CodeReviewRevisionSchema,
})
export type CodeReviewSourceIdentity = z.infer<typeof CodeReviewSourceIdentitySchema>

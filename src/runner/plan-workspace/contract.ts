import { z } from "zod"

export const PLAN_WORKSPACE_COMMIT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

// Shared with Desktop: filesystem and Git validation stay in binding.ts.
export const PlanWorkspaceBindingSchema = z.strictObject({
  directory: z
    .string()
    .min(1)
    .max(4096)
    .refine(
      (path) => path.startsWith("/") || path.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(path),
      "Plan home must be an absolute path",
    ),
  branch: z.string().min(1).max(512).nullable(),
  sourceHead: z.string().regex(PLAN_WORKSPACE_COMMIT_ID),
  sourceMode: z.enum(["home-head", "explicit-baseline"]),
  creatorSessionID: z.string().min(1).max(256),
})
export type PlanWorkspaceBinding = z.infer<typeof PlanWorkspaceBindingSchema>

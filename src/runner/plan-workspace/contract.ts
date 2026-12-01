import { z } from "zod"

export const PLAN_WORKSPACE_COMMIT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

// Shared with Desktop: filesystem and Git validation stay in binding.ts.
export const PlanWorkspaceBindingSchema = z
  .strictObject({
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
    /** A confirmed root pins the shared checkout only through first worker admission. */
    sourceMode: z.enum(["home-head", "explicit-baseline", "confirmed-root"]),
    creatorSessionID: z.string().min(1).max(256).optional(),
    /** Sessionless selection is attributed to the authenticated server operator, never a fake session. */
    origin: z.literal("operator").optional(),
  })
  .refine((binding) => binding.creatorSessionID !== undefined || binding.origin === "operator", {
    message: "A plan home records its native creator or explicit operator origin",
  })
export type PlanWorkspaceBinding = z.infer<typeof PlanWorkspaceBindingSchema>

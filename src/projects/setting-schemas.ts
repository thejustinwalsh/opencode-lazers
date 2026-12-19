import { z } from "zod"

/**
 * The one place a setting is declared: its zod schema (validates every write and every stored
 * read, and is the shape the Settings RPC returns) and its built-in default. Types, validation,
 * defaults and the RPC view are all derived from these two tables. To add a setting, whether a
 * number or a structured value such as the project profile, add one entry here:
 *
 *   profile: setting(ProfileSchema, emptyProfile)
 *
 * Values are stored as JSON text in `lazers_settings.value`, so no migration is needed. This
 * file imports only zod so the GUI bundle can share it.
 */
export type SettingDef<T extends z.ZodType = z.ZodType> = { schema: T; builtIn: z.output<T> }
const setting = <T extends z.ZodType>(schema: T, builtIn: z.output<T>): SettingDef<T> => ({
  schema,
  builtIn,
})

const worktreeCachePath = z
  .string()
  .min(1)
  .refine(
    (path) =>
      !path.startsWith("/") &&
      !/^[a-z]:/i.test(path) &&
      !path.includes("\\") &&
      !path.includes("\0") &&
      path
        .split("/")
        .every((part) => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git"),
  )
const WorktreeCopyOnWriteOptionSchema = z.union([
  z.boolean(),
  z.strictObject({ caches: z.array(worktreeCachePath) }),
])
export function worktreeCopyOnWriteOption(value: unknown) {
  const parsed = WorktreeCopyOnWriteOptionSchema.safeParse(value)
  if (!parsed.success) return undefined
  return {
    enabled: parsed.data !== false,
    caches:
      parsed.data === true
        ? ["node_modules"]
        : typeof parsed.data === "boolean"
          ? []
          : parsed.data.caches,
  }
}

const count = z.int().min(1)
const amount = z.number().finite().positive()

/** Which model decides the size and agents of an ask. */
export const DecisionModelSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("external"),
    providerID: z.string().min(1),
    modelID: z.string().min(1),
  }),
  z.strictObject({ kind: z.literal("architect") }),
])
export const DecisionSlicerSchema = z.enum(["windows", "whole", "pre-slice", "uncertainty"])

const seconds = z.int().min(0).max(2_147_483)
export const reviewTimingDefs = {
  reviewPollSeconds: setting(seconds.min(1), 240),
  reviewDiscoverySeconds: setting(seconds, 240),
  reviewMissingGraceSeconds: setting(seconds, 240),
  reviewDebounceSeconds: setting(seconds, 60),
}
export const globalSettingDefs = {
  ...reviewTimingDefs,
  developerMode: setting(z.boolean(), false),
  globalSlots: setting(count.nullable(), null),
  rootSlots: setting(count.nullable(), null),
  agingMs: setting(amount, 600_000),
  decisionModel: setting(DecisionModelSchema, { kind: "architect" as const }),
  decisionSlicer: setting(DecisionSlicerSchema, "windows" as const),
}
export const defaultCommentSkipConfidence = 0.95
export const RepositoryReviewSchema = z.strictObject({
  autoMergeMethod: z.enum(["merge", "squash", "rebase"]).optional(),
  requiredHumanApprovals: z.int().min(0).max(50),
  commentSkipConfidence: z
    .number()
    .min(0.5)
    .max(1)
    .nullable()
    .optional()
    .describe(
      "Minimum confidence for suppressing informational PR feedback. Defaults to 0.95; null disables classification.",
    ),
  draftChecks: z.array(z.string().trim().min(1).max(256)).max(100).optional(),
  retryTestJobs: z.array(z.string().trim().min(1).max(256)).max(100),
  reviewMentionApps: z
    .array(
      z
        .string()
        .trim()
        .regex(/^@?[a-z0-9]+(?:-[a-z0-9]+)*$/i)
        .max(40)
        .transform((login) => login.replace(/^@/, "").toLowerCase()),
    )
    .max(20)
    .optional()
    .describe("GitHub reviewer app logins to mention when automatic review is missing."),
})
export type RepositoryReview = z.infer<typeof RepositoryReviewSchema>
export const projectSettingDefs = {
  repositoryReview: setting(RepositoryReviewSchema, {
    requiredHumanApprovals: 0,
    retryTestJobs: [],
  }),
  limit: setting(count.nullable(), null),
  weight: setting(amount, 1),
  spendCeilingTokens: setting(count.nullable(), null),
  planningAutoDispatch: setting(z.boolean(), true),
  worktreeCopyOnWrite: setting(z.boolean(), false),
  /**
   * The default workspace mode for plans that omit one: an architect override per plan still
   * wins. PR-based delivery is the workflow direction, so isolated (each task in its own native
   * worktree) is the built-in default; shared is the coalescing exception, where one checkout
   * serializes the plan's writers.
   */
  planWorkspaceMode: setting(z.enum(["shared", "isolated"]), "isolated"),
  /** When the owner dismissed the "no verification profile" notice, as epoch milliseconds. */
  setupDismissedAt: setting(count.nullable(), null),
}

type Values<D extends Record<string, SettingDef>> = { [K in keyof D]: z.output<D[K]["schema"]> }
export type ReviewTiming = Values<typeof reviewTimingDefs>
export type GlobalSettings = Values<typeof globalSettingDefs>
export type ProjectSettings = Values<typeof projectSettingDefs>

const shape = <D extends Record<string, SettingDef>>(defs: D) =>
  Object.fromEntries(Object.entries(defs).map(([name, def]) => [name, def.schema])) as {
    [K in keyof D]: D[K]["schema"]
  }
/** The Settings RPC views, derived from the declarations. */
export const GlobalSettingsView = z.strictObject(shape(globalSettingDefs))
export const ProjectSettingsView = z.strictObject(shape(projectSettingDefs))

/** The scope value of settings and pauses that apply to every project. */
export const GLOBAL_SCOPE = "global"

import { z } from "zod"

export const OperatorTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("all") }),
  z.strictObject({
    kind: z.literal("project"),
    key: z.string().min(1),
    /** A registered checkout, when a detail or command must target one owner. */
    directory: z.string().min(1).optional(),
  }),
])
export type OperatorTarget = z.infer<typeof OperatorTargetSchema>

const OperatorCheckoutSchema = z.strictObject({
  directory: z.string(),
  canonicalDirectory: z.string(),
  loaded: z.boolean(),
})
const OperatorProjectSchema = z.strictObject({
  key: z.string(),
  code: z.string(),
  name: z.string(),
  loaded: z.boolean(),
  checkouts: z.array(OperatorCheckoutSchema),
})
const OperatorCoverageSchema = z.strictObject({
  datastore: z.strictObject({
    id: z.string(),
    kind: z.literal("lazers-plugin-database"),
  }),
  sources: z.strictObject({
    tasks: z.literal("stored-projection"),
    radar: z.literal("stored-projection"),
    automata: z.literal("stored-records"),
    models: z.literal("stored-projection"),
  }),
  projects: z.array(OperatorProjectSchema),
  gaps: z.array(
    z.strictObject({
      kind: z.enum(["other-datastores", "native-location", "producer-freshness"]),
      status: z.enum(["not-enumerated", "unavailable-when-unloaded", "source-reported"]),
    }),
  ),
})
export const OperatorScopeSchema = z.strictObject({
  target: OperatorTargetSchema,
  coverage: OperatorCoverageSchema,
  directories: z.array(z.string()),
})
export type OperatorScope = z.infer<typeof OperatorScopeSchema>
export type OperatorProject = z.infer<typeof OperatorProjectSchema>

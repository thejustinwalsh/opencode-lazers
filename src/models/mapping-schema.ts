import { z } from "zod"
import { ModelPolicy } from "../runner/schema.ts"
import { ModelMappingSubject, ModelMappingSubjectKind, isAgentSubject } from "./agent-ids.ts"

export const mappingSubjectFields = {
  persona: ModelMappingSubject,
  /** Omitted uses historical inference; explicit native-agent distinguishes colliding IDs. */
  subjectKind: ModelMappingSubjectKind.optional(),
}

export function mappingSubjectKind(persona: string, kind?: ModelMappingSubjectKind) {
  if (kind === "persona" && isAgentSubject(persona))
    throw new Error(`Unknown worker persona "${persona}"`)
  return isAgentSubject(persona, kind) ? "native-agent" : "persona"
}

export const ModelMappingTargetInputSchema = z.discriminatedUnion("scope", [
  z.strictObject({ scope: z.literal("shared") }),
  z.strictObject({ scope: z.literal("project") }),
  z.strictObject({ scope: z.literal("task"), taskID: z.uuid() }),
])
export type ModelMappingTargetInput = z.infer<typeof ModelMappingTargetInputSchema>

const ModelMappingTargetSchema = z.discriminatedUnion("scope", [
  z.strictObject({ scope: z.literal("shared") }),
  z.strictObject({ scope: z.literal("project"), projectDirectory: z.string().min(1) }),
  z.strictObject({
    scope: z.literal("task"),
    projectDirectory: z.string().min(1),
    taskID: z.uuid(),
  }),
])

export const ModelMappingUpdateSchema = z.strictObject({
  target: ModelMappingTargetInputSchema,
  ...mappingSubjectFields,
  expectedRevision: z.int().nonnegative(),
  /** Null removes an override while retaining its revision in history. */
  route: ModelPolicy.nullable(),
})
export type ModelMappingUpdate = z.infer<typeof ModelMappingUpdateSchema>

/**
 * The model never supplies a revision: the tool writes against the current mapping. An
 * earlier prompt's `expectedRevision` is dropped before validation so in-flight Architect
 * sessions keep working. The GUI route editor keeps its own guarded `expectedRevision`.
 */
export const ModelMappingToolInput = z.preprocess(
  (input) => {
    if (input === null || typeof input !== "object" || Array.isArray(input)) return input
    const { expectedRevision: _legacy, ...rest } = input as Record<string, unknown>
    return rest
  },
  ModelMappingUpdateSchema.omit({ expectedRevision: true }),
)

export const ModelMappingRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  target: ModelMappingTargetSchema,
  ...mappingSubjectFields,
  revision: z.int().positive(),
  route: ModelPolicy.nullable(),
  updatedAt: z.int().nonnegative(),
})
export type ModelMappingRecord = z.infer<typeof ModelMappingRecordSchema>

export const ModelMappingResolutionInputSchema = z.strictObject({
  ...mappingSubjectFields,
  taskID: z.uuid().optional(),
})

const ModelMappingProvenanceSchema = z.strictObject({
  target: ModelMappingTargetSchema,
  revision: z.int().positive(),
})

export const ModelMappingResolutionSchema = z.discriminatedUnion("status", [
  z.strictObject({
    schemaVersion: z.literal(1),
    status: z.literal("assigned"),
    ...mappingSubjectFields,
    personaLabel: z.string().min(1),
    route: ModelPolicy,
    provenance: ModelMappingProvenanceSchema,
  }),
  z.strictObject({
    schemaVersion: z.literal(1),
    status: z.literal("unassigned"),
    ...mappingSubjectFields,
    personaLabel: z.string().min(1),
    route: z.null(),
    provenance: z.null(),
  }),
])
export type ModelMappingResolution = z.infer<typeof ModelMappingResolutionSchema>

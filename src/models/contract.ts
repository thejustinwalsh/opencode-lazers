import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"
import { ModelPolicy } from "../runner/schema.ts"
import { MODEL_ASSIGNMENT_SUBJECTS } from "./agent-ids.ts"
import {
  ModelMappingRecordSchema,
  ModelMappingResolutionSchema,
  ModelMappingUpdateSchema,
  mappingSubjectFields,
} from "./mapping-schema.ts"
import { ModelEvidenceOutputSchema } from "./source-schema.ts"
import {
  ModelPriceSourceSettingsSchema,
  ModelPriceSourceUpdateSchema,
  ModelPriceSourceWriteOutputSchema,
} from "./price-source-settings.ts"
import {
  ModelDecisionOverviewOutputSchema,
  ModelDecisionReadInputSchema,
  ModelDecisionRowsOutputSchema,
} from "./decision-contract.ts"

const SessionID = z.string().min(1).max(200)
const OperatorProject = z.strictObject({
  kind: z.literal("project"),
  key: z.string().min(1),
  directory: z.string().min(1),
})

function modelCaller<S extends z.ZodRawShape>(shape: S) {
  return z.union([
    z.strictObject({ ...shape, sessionID: SessionID }),
    z.strictObject({ ...shape, operator: OperatorProject }),
  ])
}

export const ModelSettingsInputSchema = z.strictObject({
  taskID: z.uuid().optional(),
  /** Read one exact native agent's mapping beside the historical settings subjects. */
  agentID: z.string().min(1).max(200).optional(),
})
export type ModelSettingsInput = z.infer<typeof ModelSettingsInputSchema>
export const ModelSettingsRPCInputSchema = modelCaller(ModelSettingsInputSchema.shape)
export const ModelComparisonRPCInputSchema = modelCaller({
  filters: ModelDecisionReadInputSchema.shape.filters,
  limit: z.int().min(1).max(100).default(50),
})

export const ModelConfigureRPCInputSchema = modelCaller(ModelMappingUpdateSchema.shape)

export const ModelSourceRefreshRPCInputSchema = modelCaller({
  /** The refresh button: fetch every source now, whatever its age. */
  force: z.boolean().optional(),
})
export const ModelPriceSourceSettingsRPCInputSchema = modelCaller({})
export const ModelPriceSourceConfigureRPCInputSchema = modelCaller(
  ModelPriceSourceUpdateSchema.shape,
)

const ModelPersonaSettingsSchema = z.strictObject({
  /** A worker persona, or an agent id: both are routes in the one mapping store. */
  ...mappingSubjectFields,
  personaLabel: z.string().min(1),
  layers: z.strictObject({
    task: ModelMappingRecordSchema.nullable(),
    project: ModelMappingRecordSchema.nullable(),
    shared: ModelMappingRecordSchema.nullable(),
  }),
  resolution: ModelMappingResolutionSchema,
})

export const ModelSettingsOutputSchema = z.strictObject({
  projectDirectory: z.string().min(1),
  taskID: z.uuid().nullable(),
  // Fixed assignment subjects plus one exact custom agent when requested.
  personas: z
    .array(ModelPersonaSettingsSchema)
    .min(3)
    .max(MODEL_ASSIGNMENT_SUBJECTS.length + 1),
  /**
   * Every agent LAZERS starts, with the model native OpenCode resolves for it: a LAZERS route
   * (project, then all projects) when one is set, else the agent's native configuration, else
   * the plugin default. Absent from older servers.
   */
  agents: z
    .array(
      z.strictObject({
        agentID: z.string().min(1),
        label: z.string().min(1),
        /** The effective model; null when the agent pins none and uses the session's. */
        model: ModelPolicy.nullable(),
        source: z.enum(["project", "shared", "native", "plugin-default", "none"]),
      }),
    )
    .optional(),
})
export type ModelSettingsOutput = z.infer<typeof ModelSettingsOutputSchema>

export const ModelMappingWriteOutputSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("updated"),
    mapping: ModelMappingRecordSchema,
  }),
  z.strictObject({
    status: z.literal("conflict"),
    expectedRevision: z.int().nonnegative(),
    currentRevision: z.int().nonnegative(),
    current: ModelMappingRecordSchema.nullable(),
  }),
])

/** A pre-write refusal is authoritative: no mapping mutation was attempted. */
const ModelWriteNotWrittenSchema = z.strictObject({
  reason: z.enum(["authorization", "validation"]),
  written: z.literal(false),
})

export const Models = Rpc.define({
  id: "lazers.models",
  events: {},
  methods: {
    settings: {
      input: ModelSettingsRPCInputSchema,
      output: ModelSettingsOutputSchema,
    },
    comparison: {
      input: ModelComparisonRPCInputSchema,
      output: z.strictObject({
        overview: ModelDecisionOverviewOutputSchema,
        rows: ModelDecisionRowsOutputSchema,
      }),
    },
    configure: {
      input: ModelConfigureRPCInputSchema,
      output: ModelMappingWriteOutputSchema,
      errors: { not_written: ModelWriteNotWrittenSchema },
    },
    refreshSources: { input: ModelSourceRefreshRPCInputSchema, output: ModelEvidenceOutputSchema },
    priceSources: {
      input: ModelPriceSourceSettingsRPCInputSchema,
      output: ModelPriceSourceSettingsSchema,
    },
    configurePriceSources: {
      input: ModelPriceSourceConfigureRPCInputSchema,
      output: ModelPriceSourceWriteOutputSchema,
      errors: { not_written: ModelWriteNotWrittenSchema },
    },
  },
})

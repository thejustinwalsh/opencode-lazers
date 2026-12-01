import { z } from "zod"

export const EVALUATOR = "gambit-benefit/beta-log-ratio-v4"
export const POLICY = {
  qualityMargin: 0.05,
  nonInferiorityMargin: 0.05,
  confidence: 0.95,
  minimumPerArm: 20,
  netImprovement: 0.05,
  minimumEconomicPerArm: 30,
  economicInterval: "delta-method log cost-per-accepted ratio, two-sided 95% normal interval",
  economicAssumptions:
    "Independent task/revision clusters conditional on the realized shared overhead allocation; exchangeable matched-context ordinary runs; finite second moments; asymptotic normal ratio estimate, not a bounded or distribution-free guarantee.",
  maximumUnitShare: 0.1,
  numericalTolerance: 1e-7,
} as const

const Metric = z.strictObject({
  // Each value includes *all* work, including unsuccessful work and these
  // disjoint overhead components. Null is missing, never zero.
  work: z.number().nonnegative().nullable(),
  failedWork: z.number().nonnegative().nullable(),
  delivery: z.number().nonnegative().nullable(),
  research: z.number().nonnegative().nullable(),
  review: z.number().nonnegative().nullable(),
  revision: z.number().nonnegative().nullable(),
  initialization: z.number().nonnegative().nullable(),
  initializationUnits: z.number().int().positive(),
  basis: z.string().min(1).nullable(),
  // Read compatibility only. V2 never requires or infers a whole-unit bound.
  upperBound: z.number().positive().optional(),
})
export const Observation = z.strictObject({
  candidateID: z.string().min(1),
  unitID: z.string().min(1),
  context: z.string().min(1),
  source: z.string().min(1),
  arm: z.enum(["with", "without"]),
  design: z.enum(["randomized-v2", "observational", "active-use", "confounded", "rescue"]),
  outcome: z.enum(["success", "failure", "pending", "censored"]),
  recurrence: z.boolean().nullable(),
  money: Metric.nullable(),
  effort: Metric.nullable(),
  reviewSource: z.string().optional(),
  accounting: z
    .object({
      projectKey: z.string(),
      taskID: z.string(),
      cohortUnits: z.number().int().nonnegative(),
      exposedCandidates: z.number().int().positive(),
      sourceKey: z.string(),
      workSourceKey: z.string().optional(),
      cohortKey: z.string(),
      deliveryWatermark: z.number().int().nonnegative().optional(),
      marketBasis: z.string().nullable().optional(),
      overheadSequence: z.number().int().nonnegative().optional(),
      assumptions: z.string(),
    })
    .optional(),
})
export type Observation = z.infer<typeof Observation>
export type Metric = z.infer<typeof Metric>
export type Arm = {
  success: number
  failure: number
  pending: number
  censored: number
  unsupported: number
  recurrence: number
  recurrenceKnown: number
  moneyKnown: number
  moneyTotal: number
  moneyMax: number
  moneySquares: number
  moneySuccessTotal: number
  effortKnown: number
  effortTotal: number
  effortMax: number
  effortSquares: number
  effortSuccessTotal: number
}
export type EvaluationInput = {
  context: string
  treatment: Arm
  control: Arm
  regressions: string[]
}
export const EvaluationSummary = z.object({
  version: z.literal(EVALUATOR),
  policy: z.unknown(),
  context: z.string(),
  decision: z.enum([
    "improving",
    "cost-only",
    "effort-only",
    "harmful",
    "no-benefit",
    "unresolved",
  ]),
  reason: z.string(),
  quality: z.object({
    improvement: z.number().nullable(),
    harm: z.number().nullable(),
    equivalence: z.number().nullable(),
    nonInferiority: z.number().nullable(),
    expectedDelta: z.number(),
  }),
  recurrenceHarm: z.number().nullable(),
  economics: z.object({
    money: z.unknown(),
    effort: z.unknown(),
  }),
  counts: z.unknown(),
})
export type EvaluationSummary = z.infer<typeof EvaluationSummary>

export function metricTotal(metric: Metric | null) {
  if (!metric?.basis) return null
  const {
    initialization,
    initializationUnits,
    basis: _basis,
    upperBound: _upperBound,
    ...parts
  } = metric
  if (initialization === null || Object.values(parts).some((value) => value === null)) return null
  const total =
    Object.values(parts).reduce<number>((sum, value) => sum + (value ?? 0), 0) +
    initialization / initializationUnits
  return Number.isFinite(total) ? total : null
}

// Shared by SQL aggregation and deterministic fixtures.
export function emptyArm(): Arm {
  return {
    success: 0,
    failure: 0,
    pending: 0,
    censored: 0,
    unsupported: 0,
    recurrence: 0,
    recurrenceKnown: 0,
    moneyKnown: 0,
    moneyTotal: 0,
    moneyMax: 0,
    moneySquares: 0,
    moneySuccessTotal: 0,
    effortKnown: 0,
    effortTotal: 0,
    effortMax: 0,
    effortSquares: 0,
    effortSuccessTotal: 0,
  }
}

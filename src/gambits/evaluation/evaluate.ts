import {
  EVALUATOR,
  POLICY,
  type Arm,
  type EvaluationInput,
  type EvaluationSummary,
} from "./contract.ts"
import { differenceProbability } from "./posterior.ts"

function netInterval(t: Arm, c: Arm, metric: "money" | "effort") {
  const tn = t.success + t.failure
  const cn = c.success + c.failure
  if (!tn || !cn || t[`${metric}Known`] !== tn || c[`${metric}Known`] !== cn) return null
  // The recorded upper bound is required to be a physical/predeclared bound,
  // not an observed sample maximum. Production currently has no such producer.
  const bound = Math.max(t[`${metric}Max`], c[`${metric}Max`])
  if (
    !(bound > 0) ||
    !Number.isFinite(bound) ||
    !Number.isFinite(t[`${metric}Total`]) ||
    !Number.isFinite(c[`${metric}Total`])
  )
    return null
  const radius = (n: number) => Math.sqrt(Math.log(8 / (1 - POLICY.confidence)) / (2 * n))
  const tr = radius(tn)
  const cr = radius(cn)
  const ts = t.success / tn
  const cs = c.success / cn
  if (ts <= tr || cs <= cr) return null
  const tm = t[`${metric}Total`] / tn
  const cm = c[`${metric}Total`] / cn
  const treatmentUpper = (tm + bound * tr) / (ts - tr)
  const controlLower = Math.max(0, cm - bound * cr) / Math.min(1, cs + cr)
  const treatmentLower = Math.max(0, tm - bound * tr) / Math.min(1, ts + tr)
  const controlUpper = (cm + bound * cr) / (cs - cr)
  return {
    treatmentPerAccepted: t[`${metric}Total`] / t.success,
    controlPerAccepted: c[`${metric}Total`] / c.success,
    treatmentUpper,
    controlLower,
    supportedImprovement: treatmentUpper < controlLower * (1 - POLICY.netImprovement),
    noPracticalImprovement: treatmentLower >= controlUpper * (1 - POLICY.netImprovement),
  }
}

/** Context-separated, fresh priors for every immutable candidate revision. */
export function evaluateBenefit(input: EvaluationInput): EvaluationSummary {
  const { treatment: t, control: c } = input
  const improvement = differenceProbability(t, c, POLICY.qualityMargin)
  const harm = differenceProbability(c, t, POLICY.qualityMargin)
  const nonInferiority = differenceProbability(t, c, -POLICY.nonInferiorityMargin)
  const equivalence =
    improvement === null || harm === null ? null : Math.max(0, 1 - improvement - harm)
  const recurrenceHarm = differenceProbability(
    { success: t.recurrence, failure: t.recurrenceKnown - t.recurrence },
    { success: c.recurrence, failure: c.recurrenceKnown - c.recurrence },
    POLICY.qualityMargin,
  )
  const economics = { money: netInterval(t, c, "money"), effort: netInterval(t, c, "effort") }
  const result: EvaluationSummary = {
    version: EVALUATOR,
    policy: POLICY,
    context: input.context,
    decision: "unresolved",
    reason:
      "Sparse, pending, censored, observational or confounded data; no supported controlled conclusion.",
    quality: {
      improvement,
      harm,
      equivalence,
      nonInferiority,
      expectedDelta:
        (t.success + 1) / (t.success + t.failure + 2) -
        (c.success + 1) / (c.success + c.failure + 2),
    },
    recurrenceHarm,
    economics,
    counts: { treatment: t, control: c, regressions: input.regressions },
  }
  if (input.regressions.length) {
    result.decision = "harmful"
    result.reason =
      "Concrete regression explicitly attributed to this revision; economic gains cannot override it."
    return result
  }
  if (
    [t, c].some(
      (arm) =>
        arm.unsupported ||
        arm.pending ||
        arm.censored ||
        arm.success + arm.failure < POLICY.minimumPerArm,
    )
  )
    return result
  if (
    (harm ?? 0) >= POLICY.confidence ||
    (t.recurrenceKnown === t.success + t.failure &&
      c.recurrenceKnown === c.success + c.failure &&
      (recurrenceHarm ?? 0) >= POLICY.confidence)
  ) {
    result.decision = "harmful"
    result.reason = "Controlled correctness or recurrence regression exceeds the practical margin."
  } else if ((improvement ?? 0) >= POLICY.confidence) {
    result.decision = "improving"
    result.reason = "P(correctness delta >= 5pp) >= 95%."
  } else if ((nonInferiority ?? 0) >= POLICY.confidence && economics.money?.supportedImprovement) {
    result.decision = "cost-only"
    result.reason =
      "Correctness non-inferior within 5pp; full net cost per accepted unit improves by at least 5% at 95% simultaneous confidence."
  } else if ((nonInferiority ?? 0) >= POLICY.confidence && economics.effort?.supportedImprovement) {
    result.decision = "effort-only"
    result.reason =
      "Correctness non-inferior within 5pp; full active effort per accepted unit improves by at least 5% at 95% simultaneous confidence."
  } else if ((equivalence ?? 0) >= POLICY.confidence) {
    // Unknown economics cannot prove absence of worthwhile benefit.
    if (economics.money?.noPracticalImprovement && economics.effort?.noPracticalImprovement) {
      result.decision = "no-benefit"
      result.reason = "Correctness equivalent within 5pp; neither measured net metric qualifies."
    } else
      result.reason =
        "Correctness equivalent; incomplete net-cost/effort coverage leaves potential economic benefit unresolved."
  } else result.reason = "Controlled posterior does not meet the recorded decision confidence."
  return result
}

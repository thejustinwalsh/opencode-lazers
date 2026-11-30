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
  if (![t, c].every((arm) => completeMetric(arm, metric))) return null
  // The recorded upper bound is required to be a physical/predeclared bound,
  // not an observed sample maximum. Production currently has no such producer.
  const bound = Math.max(t[`${metric}Max`], c[`${metric}Max`])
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

function completeMetric(arm: Arm, metric: "money" | "effort") {
  const n = arm.success + arm.failure
  return (
    n > 0 &&
    arm[`${metric}Known`] === n &&
    arm[`${metric}Max`] > 0 &&
    Number.isFinite(arm[`${metric}Max`]) &&
    Number.isFinite(arm[`${metric}Total`])
  )
}

function qualitySummary(t: Arm, c: Arm): EvaluationSummary["quality"] {
  const improvement = differenceProbability(t, c, POLICY.qualityMargin)
  const harm = differenceProbability(c, t, POLICY.qualityMargin)
  return {
    improvement,
    harm,
    equivalence: improvement === null || harm === null ? null : Math.max(0, 1 - improvement - harm),
    nonInferiority: differenceProbability(t, c, -POLICY.nonInferiorityMargin),
    expectedDelta:
      (t.success + 1) / (t.success + t.failure + 2) - (c.success + 1) / (c.success + c.failure + 2),
  }
}

function recurrenceProbability(t: Arm, c: Arm) {
  return differenceProbability(
    { success: t.recurrence, failure: t.recurrenceKnown - t.recurrence },
    { success: c.recurrence, failure: c.recurrenceKnown - c.recurrence },
    POLICY.qualityMargin,
  )
}

function supportedArm(arm: Arm) {
  return (
    !arm.unsupported &&
    !arm.pending &&
    !arm.censored &&
    arm.success + arm.failure >= POLICY.minimumPerArm
  )
}

function controlledHarm(result: EvaluationSummary, t: Arm, c: Arm) {
  return (
    (result.quality.harm ?? 0) >= POLICY.confidence ||
    (t.recurrenceKnown === t.success + t.failure &&
      c.recurrenceKnown === c.success + c.failure &&
      (result.recurrenceHarm ?? 0) >= POLICY.confidence)
  )
}

type Decision = Pick<EvaluationSummary, "decision" | "reason">
type Economics = { money: ReturnType<typeof netInterval>; effort: ReturnType<typeof netInterval> }

function economicDecision(economics: Economics): Decision {
  if (economics.money?.supportedImprovement)
    return {
      decision: "cost-only",
      reason:
        "Correctness non-inferior within 5pp; full net cost per accepted unit improves by at least 5% at 95% simultaneous confidence.",
    }
  if (economics.effort?.supportedImprovement)
    return {
      decision: "effort-only",
      reason:
        "Correctness non-inferior within 5pp; full active effort per accepted unit improves by at least 5% at 95% simultaneous confidence.",
    }
  return { decision: "unresolved", reason: "No supported economic improvement." }
}

function equivalentDecision(economics: Economics): Decision {
  // Unknown economics cannot prove absence of worthwhile benefit.
  if (economics.money?.noPracticalImprovement && economics.effort?.noPracticalImprovement)
    return {
      decision: "no-benefit",
      reason: "Correctness equivalent within 5pp; neither measured net metric qualifies.",
    }
  return {
    decision: "unresolved",
    reason:
      "Correctness equivalent; incomplete net-cost/effort coverage leaves potential economic benefit unresolved.",
  }
}

function controlledDecision(
  result: EvaluationSummary,
  t: Arm,
  c: Arm,
  economics: Economics,
): Decision {
  if (controlledHarm(result, t, c))
    return {
      decision: "harmful",
      reason: "Controlled correctness or recurrence regression exceeds the practical margin.",
    }
  return controlledBenefit(result.quality, economics)
}

function controlledBenefit(quality: EvaluationSummary["quality"], economics: Economics): Decision {
  if (confident(quality.improvement))
    return { decision: "improving", reason: "P(correctness delta >= 5pp) >= 95%." }
  if (confident(quality.nonInferiority)) {
    const economic = economicDecision(economics)
    if (economic.decision !== "unresolved") return economic
  }
  if (confident(quality.equivalence)) return equivalentDecision(economics)
  return {
    decision: "unresolved",
    reason: "Controlled posterior does not meet the recorded decision confidence.",
  }
}

function confident(probability: number | null) {
  return (probability ?? 0) >= POLICY.confidence
}

/** Context-separated, fresh priors for every immutable candidate revision. */
export function evaluateBenefit(input: EvaluationInput): EvaluationSummary {
  const { treatment: t, control: c } = input
  const economics = { money: netInterval(t, c, "money"), effort: netInterval(t, c, "effort") }
  const result: EvaluationSummary = {
    version: EVALUATOR,
    policy: POLICY,
    context: input.context,
    decision: "unresolved",
    reason:
      "Sparse, pending, censored, observational or confounded data; no supported controlled conclusion.",
    quality: qualitySummary(t, c),
    recurrenceHarm: recurrenceProbability(t, c),
    economics,
    counts: { treatment: t, control: c, regressions: input.regressions },
  }
  if (input.regressions.length) {
    result.decision = "harmful"
    result.reason =
      "Concrete regression explicitly attributed to this revision; economic gains cannot override it."
    return result
  }
  if (![t, c].every(supportedArm)) return result
  return { ...result, ...controlledDecision(result, t, c, economics) }
}

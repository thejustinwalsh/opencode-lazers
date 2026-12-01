import {
  EVALUATOR,
  POLICY,
  type Arm,
  type EvaluationInput,
  type EvaluationSummary,
} from "./contract.ts"
import { differenceProbability } from "./posterior.ts"
import { netInterval } from "./economics.ts"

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
        "Correctness non-inferior within 5pp; full net cost per accepted unit improves by at least 5% under the recorded asymptotic 95% log-ratio assumptions.",
    }
  if (economics.effort?.supportedImprovement)
    return {
      decision: "effort-only",
      reason:
        "Correctness non-inferior within 5pp; full active effort per accepted unit improves by at least 5% under the recorded asymptotic 95% log-ratio assumptions.",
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

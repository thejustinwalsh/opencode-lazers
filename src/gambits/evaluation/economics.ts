import { POLICY, type Arm } from "./contract.ts"

type MetricName = "money" | "effort"

function ratioSample(arm: Arm, metric: MetricName) {
  const n = arm.success + arm.failure
  if (n < POLICY.minimumEconomicPerArm || arm[`${metric}Known`] !== n) return null
  if (arm.success < POLICY.minimumPerArm) return null
  const total = arm[`${metric}Total`]
  const squares = arm[`${metric}Squares`]
  const acceptedTotal = arm[`${metric}SuccessTotal`]
  const maximum = arm[`${metric}Max`]
  if (![total, squares, acceptedTotal, maximum].every(Number.isFinite)) return null
  if (total <= 0 || squares <= 0 || maximum <= 0) return null
  if (maximum / total > POLICY.maximumUnitShare) return null
  if (acceptedTotal < 0 || acceptedTotal > total) return null
  const ratio = total / arm.success
  // Cluster residual X - R*Y has sample mean zero; Y is acceptance (0/1).
  const residual = squares - 2 * ratio * acceptedTotal + ratio * ratio * arm.success
  if (residual < -1e-8 * squares || squares < (total * total) / n - 1e-8 * squares) return null
  const variance = Math.max(0, residual) / (n - 1)
  const logVariance = variance / (n * (total / n) ** 2)
  return { ratio, logVariance }
}

/** Ordinary-run comparison, not a distribution-free causal savings guarantee.
 * Full net totals include failed clusters. No clipping, overrun deletion or
 * sample-maximum-as-bound. High-leverage and small cohorts remain unresolved.
 */
export function netInterval(t: Arm, c: Arm, metric: MetricName) {
  const treatment = ratioSample(t, metric)
  const control = ratioSample(c, metric)
  if (!treatment || !control) return null
  const logRatio = Math.log(treatment.ratio / control.ratio)
  const standardError = Math.sqrt(treatment.logVariance + control.logVariance)
  const radius = 1.959963984540054 * standardError
  const lowerRatio = Math.exp(logRatio - radius)
  const upperRatio = Math.exp(logRatio + radius)
  if (![lowerRatio, upperRatio].every(Number.isFinite)) return null
  return {
    treatmentPerAccepted: treatment.ratio,
    controlPerAccepted: control.ratio,
    lowerRatio,
    upperRatio,
    standardError,
    supportedImprovement: upperRatio < 1 - POLICY.netImprovement,
    noPracticalImprovement: lowerRatio >= 1 - POLICY.netImprovement,
  }
}

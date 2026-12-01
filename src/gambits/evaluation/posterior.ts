// Integer Beta posteriors. Log-factorials avoid overflow; the incomplete-beta
// continued fraction uses Lentz's method (200 iterations, relative tolerance 3e-14).
function logBeta(a: number, b: number) {
  let value = 0
  for (let i = 1; i < a; i++) value += Math.log(i)
  for (let i = 1; i < b; i++) value += Math.log(i)
  for (let i = 1; i < a + b; i++) value -= Math.log(i)
  return value
}

function fraction(a: number, b: number, x: number) {
  const tiny = 1e-300
  const nonzero = (value: number) => (Math.abs(value) < tiny ? tiny : value)
  let c = 1
  let d = 1 / nonzero(1 - ((a + b) * x) / (a + 1))
  let h = d
  for (let m = 1; m <= 200; m++) {
    for (const aa of [
      (m * (b - m) * x) / ((a + 2 * m - 1) * (a + 2 * m)),
      (-(a + m) * (a + b + m) * x) / ((a + 2 * m) * (a + 2 * m + 1)),
    ]) {
      d = 1 / nonzero(1 + aa * d)
      c = nonzero(1 + aa / c)
      const delta = d * c
      h *= delta
      if (aa < 0 && Math.abs(delta - 1) < 3e-14) return h
    }
  }
  return Number.NaN
}

function beta(a: number, b: number) {
  const normalizer = logBeta(a, b)
  return {
    density(x: number) {
      if (x <= 0) return a === 1 ? b : 0
      if (x >= 1) return b === 1 ? a : 0
      return Math.exp((a - 1) * Math.log(x) + (b - 1) * Math.log1p(-x) - normalizer)
    },
    cdf(x: number): number {
      if (x <= 0) return 0
      if (x >= 1) return 1
      const front = Math.exp(a * Math.log(x) + b * Math.log1p(-x) - normalizer)
      return x < (a + 1) / (a + b + 2)
        ? (front * fraction(a, b, x)) / a
        : 1 - (front * fraction(b, a, 1 - x)) / b
    },
  }
}

/** P(p_t - p_c >= margin), independent Beta(1+success,1+failure).
 * Composite midpoint quadrature, doubling 512..131072. An unconverged or
 * unsupported posterior cannot drive a transition. No RNG or model judgement.
 */
export function differenceProbability(
  treatment: { success: number; failure: number },
  control: { success: number; failure: number },
  margin: number,
) {
  const counts = [treatment.success, treatment.failure, control.success, control.failure]
  if (counts.some((n) => !Number.isSafeInteger(n) || n < 0 || n > 100_000)) return null
  const t = beta(treatment.success + 1, treatment.failure + 1)
  const c = beta(control.success + 1, control.failure + 1)
  const start = Math.max(0, margin)
  let previous = Number.NaN
  for (let steps = 512; steps <= 131072; steps *= 2) {
    const width = (1 - start) / steps
    let sum = 0
    let mass = 0
    for (let i = 0; i < steps; i++) {
      const x = start + (i + 0.5) * width
      sum += t.density(x) * c.cdf(x - margin)
      mass += t.density(x)
    }
    const value = sum * width
    const expectedMass = 1 - t.cdf(start)
    if (Math.abs(value - previous) < 1e-7 && Math.abs(mass * width - expectedMass) < 1e-6)
      return Math.max(0, Math.min(1, value))
    previous = value
  }
  return null
}

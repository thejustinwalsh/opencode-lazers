import { expect, test } from "bun:test"
import { differenceProbability } from "../../../src/gambits/evaluation/posterior.ts"
import { evaluateBenefit } from "../../../src/gambits/evaluation/evaluate.ts"
import {
  emptyArm,
  metricTotal,
  type Arm,
  type Metric,
} from "../../../src/gambits/evaluation/contract.ts"

const arm = (success: number, failure: number, patch: Partial<Arm> = {}): Arm => ({
  ...emptyArm(),
  success,
  failure,
  ...patch,
})
const evaluate = (treatment: Arm, control: Arm, regressions: string[] = []) =>
  evaluateBenefit({ context: "exact-context", treatment, control, regressions })
const economic = (success: number, failure: number, cost: number, effort = cost) =>
  arm(success, failure, {
    moneyKnown: success + failure,
    moneyTotal: cost * (success + failure),
    moneyMax: cost,
    moneySquares: cost * cost * (success + failure),
    moneySuccessTotal: cost * success,
    effortKnown: success + failure,
    effortTotal: effort * (success + failure),
    effortMax: effort,
    effortSquares: effort * effort * (success + failure),
    effortSuccessTotal: effort * success,
  })

test("integer Beta integrator matches analytic uniform probabilities and symmetry", () => {
  const prior = { success: 0, failure: 0 }
  expect(differenceProbability(prior, prior, 0.05)).toBeCloseTo(0.95 ** 2 / 2, 7)
  expect(differenceProbability(prior, prior, -0.05)).toBeCloseTo(1 - 0.95 ** 2 / 2, 7)
  expect(differenceProbability(arm(8, 2), arm(2, 8), 0)).toBeCloseTo(0.9955389032077, 7)
  expect(differenceProbability(arm(100001, 0), prior, 0.05)).toBeNull()
  expect(differenceProbability(arm(79, 1), arm(79, 1), -0.05)).toBeGreaterThan(0.95)
})

test("quality uses independent fresh Beta(1,1), practical 5pp and 95% posterior confidence", () => {
  const improving = evaluate(arm(160, 40), arm(100, 100))
  expect(improving.decision).toBe("improving")
  expect(improving.quality.improvement).toBeGreaterThan(0.999)
  expect(improving.policy).toMatchObject({
    qualityMargin: 0.05,
    confidence: 0.95,
    nonInferiorityMargin: 0.05,
    numericalTolerance: 1e-7,
  })
  expect(evaluate(arm(100, 100), arm(160, 40)).decision).toBe("harmful")
  expect(evaluate(arm(1, 0), arm(0, 1)).decision).toBe("unresolved")
  expect(evaluate(arm(0, 0), arm(0, 0)).quality.expectedDelta).toBe(0)
})

test("missing controls, rescue/confounding, pending and censored work cannot promote or retire as ineffective", () => {
  for (const patch of [{ unsupported: 1 }, { pending: 1 }, { censored: 1 }]) {
    expect(evaluate(arm(160, 40, patch), arm(100, 100)).decision).toBe("unresolved")
    expect(
      evaluate(economic(90000, 10000, 10), {
        ...economic(90000, 10000, 10),
        ...patch,
      }).decision,
    ).toBe("unresolved")
  }
  expect(evaluate(arm(160, 40), emptyArm()).decision).toBe("unresolved")
  expect(evaluate(arm(100, 100), arm(160, 40), ["native-failed-check"]).decision).toBe("harmful")
  expect(evaluate(emptyArm(), emptyArm(), ["attributed-check"]).decision).toBe("harmful")
})

test("separate net cost and effort promotion require correctness non-inferiority", () => {
  const cost = evaluate(economic(9000, 1000, 10), economic(9000, 1000, 30))
  expect(cost.decision).toBe("cost-only")
  expect(cost.quality.nonInferiority).toBeGreaterThan(0.95)
  expect(cost.economics.money).toMatchObject({ supportedImprovement: true })
  expect(evaluate(economic(9000, 1000, 30, 10), economic(9000, 1000, 30, 30)).decision).toBe(
    "effort-only",
  )
  expect(evaluate(economic(100, 100, 1), economic(160, 40, 30)).decision).toBe("harmful")
  expect(
    evaluate(economic(9000, 1000, 10), economic(9000, 1000, 30), ["regression"]).decision,
  ).toBe("harmful")
  expect(evaluate(economic(90, 10, 10), economic(90, 10, 30)).decision).toBe("unresolved")
})

test("ordinary-run log-ratio interval records asymptotic assumptions, covariance and no invented total bound", () => {
  const treatment = economic(9000, 1000, 10)
  const control = economic(9000, 1000, 30)
  const radius = 1.959963984540054 * Math.sqrt((2 * (1 / 0.9 - 1)) / 9999)
  const interval = evaluate(treatment, control).economics.money
  expect(interval).toMatchObject({
    treatmentPerAccepted: 100000 / 9000,
    controlPerAccepted: 300000 / 9000,
    upperRatio: Math.exp(Math.log(1 / 3) + radius),
    lowerRatio: Math.exp(Math.log(1 / 3) - radius),
  })
  for (const patch of [
    { moneyKnown: 9999 },
    { moneyTotal: Number.POSITIVE_INFINITY },
    { moneyMax: Number.POSITIVE_INFINITY },
    { moneyMax: 0 },
    { moneySquares: 0 },
    { moneySuccessTotal: -1 },
  ]) {
    expect(evaluate({ ...treatment, ...patch }, control).economics.money).toBeNull()
    expect(evaluate(treatment, { ...control, ...patch }).economics.money).toBeNull()
  }
  expect(evaluate(treatment, control).policy).toMatchObject({
    economicAssumptions: expect.stringContaining("finite second moments"),
  })
  // A sparse acceptance denominator cannot support a cost-per-accepted ratio.
  expect(evaluate(economic(1, 9999, 10), control).economics.money).toBeNull()
  expect(
    evaluate({ ...treatment, moneyMax: treatment.moneyTotal / 2 }, control).economics.money,
  ).toBeNull()
  expect(evaluate(economic(9000, 1000, 28.5), control).decision).toBe("unresolved")
})

test("net treatment includes failed work and every overhead component, with explicit initialization amortization", () => {
  const metric: Metric = {
    work: 10,
    failedWork: 5,
    delivery: 1,
    research: 2,
    review: 3,
    revision: 4,
    initialization: 100,
    initializationUnits: 10,
    basis: "complete measured USD + chosen price source",
    upperBound: 40,
  }
  expect(metricTotal(metric)).toBe(35)
  expect(metricTotal({ ...metric, failedWork: null })).toBeNull()
  expect(metricTotal({ ...metric, basis: null })).toBeNull()
  expect(metricTotal({ ...metric, upperBound: 30 })).toBe(35)
  expect(
    metricTotal({
      ...metric,
      work: 0,
      failedWork: 0,
      delivery: 0,
      research: 0,
      review: 0,
      revision: 0,
      initialization: 0,
    }),
  ).toBe(0)
  // Delivery/Builder overhead cancels an apparent work-only saving.
  expect(evaluate(economic(90000, 10000, 35), economic(90000, 10000, 30)).decision).toBe(
    "no-benefit",
  )
})

test("quality equivalence alone cannot disprove unmeasured economic benefit; full equivalence retires", () => {
  const unknown = evaluate(arm(90000, 10000), arm(90000, 10000))
  expect(unknown.quality.equivalence).toBeGreaterThan(0.95)
  expect(unknown.decision).toBe("unresolved")
  expect(unknown.economics.money).toBeNull()
  const complete = { ...economic(90000, 10000, 10), moneyMax: 30, effortMax: 30 }
  const equivalent = evaluate(complete, complete)
  expect(equivalent.decision).toBe("no-benefit")
})

test("recurrence is a separate adverse event and can veto lower cost", () => {
  expect(
    evaluate(
      { ...economic(900, 100, 1), recurrence: 500, recurrenceKnown: 1000 },
      { ...economic(900, 100, 30), recurrence: 100, recurrenceKnown: 1000 },
    ).decision,
  ).toBe("harmful")
})

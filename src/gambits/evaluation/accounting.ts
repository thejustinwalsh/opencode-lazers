import { fingerprint } from "../../identity.ts"
import type { Database } from "bun:sqlite"
import type { DeliveryReceipt } from "../delivery/contract.ts"
import type { Metric, Observation } from "./contract.ts"
import { unattributedWork } from "./unattributed-work.ts"

type Totals = {
  count: number
  moneyKnown: number
  money: number | null
  effortKnown: number
  effort: number | null
}

function groupTotals(
  db: Database,
  projectKey: string,
  category: string,
  taskID: string | null,
): Totals {
  return db
    .query<Totals, [string, string, string | null]>(
      `SELECT COUNT(*) AS count,COUNT(s.money) AS moneyKnown,SUM(s.money) AS money,
      COUNT(s.effort) AS effortKnown,SUM(s.effort) AS effort
     FROM gambit_economic_current c JOIN gambit_economic_sources s ON s.sequence=c.sequence
     WHERE c.project_key=? AND s.category=? AND s.task_id IS ?`,
    )
    .get(projectKey, category, taskID)!
}

function knownTotal(group: Totals, metric: "money" | "effort", emptyAllowed: boolean) {
  if (!group.count) return emptyAllowed ? 0 : null
  return group[`${metric}Known`] === group.count ? group[metric] : null
}

function marketBasis(db: Database, projectKey: string, taskID: string | null) {
  return db
    .query<{ n: number; basis: string | null }, [string, string | null]>(
      `SELECT COUNT(DISTINCT json_extract(s.source_json,'$.source.prices[0].marketBasis')) AS n,
        MIN(json_extract(s.source_json,'$.source.prices[0].marketBasis')) AS basis
       FROM gambit_economic_current c JOIN gambit_economic_sources s ON s.sequence=c.sequence
       WHERE c.project_key=? AND s.money IS NOT NULL AND s.task_id IS ?`,
    )
    .get(projectKey, taskID)!
}

function latestPublication(db: Database, projectKey: string, taskID: string | null) {
  return db
    .query<{ sequence: number }, [string, string | null]>(
      `SELECT COALESCE(MAX(sequence),0) AS sequence FROM gambit_economic_sources
     WHERE project_key=? AND task_id IS ?`,
    )
    .get(projectKey, taskID)!.sequence
}

export function accountingBasis(db: Database, projectKey: string) {
  const units = db
    .query<{ n: number }, [string]>(
      `SELECT COUNT(*) AS n FROM (
      SELECT task_id,task_revision FROM gambit_deliveries
      WHERE project_key=? AND json_extract(receipt_json,'$.arm')!='without'
      GROUP BY task_id,task_revision)`,
    )
    .get(projectKey)!.n
  const deliveryWatermark = db
    .query<{ n: number }, [string]>(
      "SELECT COALESCE(MAX(sequence),0) AS n FROM gambit_deliveries WHERE project_key=?",
    )
    .get(projectKey)!.n
  const overheadSequence = latestPublication(db, projectKey, null)
  return {
    units,
    deliveryWatermark,
    overheadSequence,
    cohortKey: fingerprint({ overheadSequence, deliveryWatermark, units }),
    initialization: groupTotals(db, projectKey, "initialization", null),
    review: groupTotals(db, projectKey, "review", null),
    market: marketBasis(db, projectKey, null),
  }
}

function cohort(db: Database, receipt: DeliveryReceipt, units: number) {
  const exposed = db
    .query<{ n: number }, [string, string, number]>(
      `SELECT COUNT(DISTINCT candidate_id) AS n FROM gambit_deliveries
     WHERE project_key=? AND task_id=? AND task_revision=?
     AND json_extract(receipt_json,'$.arm')!='without'`,
    )
    .get(receipt.projectKey, receipt.taskID, receipt.taskRevision)!.n
  return { units, exposed: Math.max(1, exposed) }
}

function metricFor(
  metric: "money" | "effort",
  groups: { work: Totals; initialization: Totals; review: Totals },
  allocation: ReturnType<typeof cohort>,
  receipt: DeliveryReceipt,
  outcome: Observation["outcome"],
  basis: string,
  workUnattributed: boolean,
): Metric {
  const work = workUnattributed ? null : knownTotal(groups.work, metric, false)
  const treatment = receipt.arm !== "without"
  const initialization = knownTotal(groups.initialization, metric, false)
  const review = knownTotal(groups.review, metric, true)
  const divisor = allocation.units * allocation.exposed
  return {
    work: outcome === "success" ? work : 0,
    failedWork: outcome === "success" ? 0 : work,
    // Delivery context is already charged in actual worker calls/spans. Research
    // and rewriting are inside initialization/review operations, not a second fee.
    delivery: 0,
    research: 0,
    revision: 0,
    review: !treatment ? 0 : review === null || !divisor ? null : review / divisor,
    initialization: !treatment
      ? 0
      : initialization === null
        ? null
        : initialization / allocation.exposed,
    initializationUnits: Math.max(1, allocation.units),
    basis,
  }
}

/** Gambits allocates existing measured operation values only. Every failed/retry
 * or unchanged-review Builder run contributes; all observed exposed task units,
 * including failed/pending/censored units, share overhead, never future units.
 */
export function collectedEconomics(
  db: Database,
  receipt: DeliveryReceipt,
  outcome: Observation["outcome"],
  projectDirectory: string,
  shared: ReturnType<typeof accountingBasis>,
) {
  const groups = {
    work: groupTotals(db, receipt.projectKey, "work", receipt.taskID),
    initialization: shared.initialization,
    review: shared.review,
  }
  const allocation = cohort(db, receipt, shared.units)
  const workSourceKey = String(latestPublication(db, receipt.projectKey, receipt.taskID))
  const key = fingerprint([shared.overheadSequence, workSourceKey])
  const gaps = unattributedWork(db, receipt.taskID, projectDirectory, receipt.projectKey)
  const market = marketBasis(db, receipt.projectKey, receipt.taskID)
  const mixedPrices =
    market.n > 1 ||
    shared.market.n > 1 ||
    Boolean(market.basis && shared.market.basis && market.basis !== shared.market.basis)
  const assumptions =
    "Market inference USD and native/check active elapsed spans; exclusively owned single-input sessions; categorized call sums reconcile to terminal native totals; no unrecorded external inference. Delivery is included in worker usage. Builder research/revision are included once in init/review; all project Builder overhead is divided equally over observed exposed task units and equally among their exposed candidates. Future work receives no amortization."
  const basis = JSON.stringify({
    version: 4,
    sourceKey: key,
    allocation,
    gaps: gaps.facts,
    assumptions,
  })
  return {
    money: metricFor(
      "money",
      groups,
      allocation,
      receipt,
      outcome,
      basis,
      gaps.paidWork || mixedPrices,
    ),
    effort: metricFor("effort", groups, allocation, receipt, outcome, basis, gaps.activeEffort),
    accounting: {
      projectKey: receipt.projectKey,
      taskID: receipt.taskID,
      cohortUnits: allocation.units,
      exposedCandidates: allocation.exposed,
      sourceKey: key,
      workSourceKey,
      assumptions,
      cohortKey: shared.cohortKey,
      deliveryWatermark: shared.deliveryWatermark,
      overheadSequence: shared.overheadSequence,
      marketBasis: market.basis ?? shared.market.basis,
    },
  }
}

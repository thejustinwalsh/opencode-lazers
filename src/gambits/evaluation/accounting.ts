import { createHash } from "node:crypto"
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

function groupTotals(db: Database, receipt: DeliveryReceipt, category: string): Totals {
  return db
    .query<Totals, [string, string, string]>(
      `SELECT COUNT(*) AS count,COUNT(s.money) AS moneyKnown,SUM(s.money) AS money,
      COUNT(s.effort) AS effortKnown,SUM(s.effort) AS effort
     FROM gambit_economic_current c JOIN gambit_economic_sources s ON s.sequence=c.sequence
     WHERE c.project_key=? AND s.category=? AND (s.task_id=? OR s.task_id IS NULL)`,
    )
    .get(receipt.projectKey, category, receipt.taskID)!
}

function knownTotal(group: Totals, metric: "money" | "effort", emptyAllowed: boolean) {
  if (!group.count) return emptyAllowed ? 0 : null
  return group[`${metric}Known`] === group.count ? group[metric] : null
}

function marketBasis(db: Database, receipt: DeliveryReceipt) {
  return db
    .query<{ n: number; basis: string | null }, [string, string]>(
      `SELECT COUNT(DISTINCT json_extract(s.source_json,'$.source.prices[0].marketBasis')) AS n,
        MIN(json_extract(s.source_json,'$.source.prices[0].marketBasis')) AS basis
       FROM gambit_economic_current c JOIN gambit_economic_sources s ON s.sequence=c.sequence
       WHERE c.project_key=? AND s.money IS NOT NULL AND (s.task_id=? OR s.task_id IS NULL)`,
    )
    .get(receipt.projectKey, receipt.taskID)!
}

function sourceKey(
  db: Database,
  receipt: DeliveryReceipt,
  scope: "all" | "overhead" | "work" = "all",
) {
  const digest = createHash("sha256")
  let after = 0
  for (;;) {
    const rows = db
      .query<{ sequence: number; source_key: string }, [string, string, string, string, number]>(
        `SELECT s.sequence,s.source_key FROM gambit_economic_current c
       JOIN gambit_economic_sources s ON s.sequence=c.sequence
       WHERE c.project_key=? AND (s.task_id=? OR s.task_id IS NULL)
        AND (?!='overhead' OR s.task_id IS NULL)
        AND (?!='work' OR s.task_id IS NOT NULL)
       AND s.sequence>? ORDER BY s.sequence LIMIT 100`,
      )
      .all(receipt.projectKey, receipt.taskID, scope, scope, after)
    for (const row of rows) digest.update(row.source_key)
    if (rows.length < 100) return digest.digest("hex")
    after = rows.at(-1)!.sequence
  }
}

function cohort(db: Database, receipt: DeliveryReceipt) {
  const units = db
    .query<{ n: number }, [string]>(
      `SELECT COUNT(*) AS n FROM (
      SELECT task_id,task_revision FROM gambit_deliveries
      WHERE project_key=? AND json_extract(receipt_json,'$.arm')!='without'
      GROUP BY task_id,task_revision)`,
    )
    .get(receipt.projectKey)!.n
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
) {
  const groups = {
    work: groupTotals(db, receipt, "work"),
    initialization: groupTotals(db, receipt, "initialization"),
    review: groupTotals(db, receipt, "review"),
  }
  const allocation = cohort(db, receipt)
  const key = sourceKey(db, receipt)
  const gaps = unattributedWork(db, receipt.taskID, projectDirectory, receipt.projectKey)
  const market = marketBasis(db, receipt)
  const deliveryWatermark = db
    .query<{ n: number }, [string]>(
      "SELECT COALESCE(MAX(sequence),0) AS n FROM gambit_deliveries WHERE project_key=?",
    )
    .get(receipt.projectKey)!.n
  const cohortKey = fingerprint({
    overhead: sourceKey(db, receipt, "overhead"),
    deliveryWatermark,
    units: allocation.units,
  })
  const assumptions =
    "Market inference USD and native/check active elapsed spans; exclusively owned single-input sessions; categorized call sums reconcile to terminal native totals; no unrecorded external inference. Delivery is included in worker usage. Builder research/revision are included once in init/review; all project Builder overhead is divided equally over observed exposed task units and equally among their exposed candidates. Future work receives no amortization."
  const basis = JSON.stringify({
    version: 3,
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
      gaps.paidWork || market.n > 1,
    ),
    effort: metricFor("effort", groups, allocation, receipt, outcome, basis, gaps.activeEffort),
    accounting: {
      projectKey: receipt.projectKey,
      taskID: receipt.taskID,
      cohortUnits: allocation.units,
      exposedCandidates: allocation.exposed,
      sourceKey: key,
      workSourceKey: sourceKey(db, receipt, "work"),
      assumptions,
      cohortKey,
      deliveryWatermark,
      marketBasis: market.basis,
    },
  }
}

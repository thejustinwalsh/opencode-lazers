import type { Database } from "bun:sqlite"
import type { TaskRepository } from "../../storage.ts"
import type { ManagedUsageIndexReader } from "../../models/managed-usage-valuation.ts"
import { refreshBuilderSources } from "./accounting-sources.ts"
import { refreshBuilderReportSources } from "./accounting-reports.ts"
import { fingerprint } from "../../identity.ts"

type Cursor = {
  builder_after: number
  builder_revision: number
  builder_started: number
  builder_completed: number
  builder_prices: string | null
}

const state = (db: Database, projectKey: string) =>
  db
    .query<Cursor, [string]>(
      `SELECT builder_after,builder_revision,builder_started,builder_completed,builder_prices
     FROM gambit_evaluation_cursor WHERE project_key=?`,
    )
    .get(projectKey)

export function builderOverheadCurrent(db: Database, projectKey: string) {
  const cursor = state(db, projectKey)
  return (
    !!cursor && cursor.builder_after === 0 && cursor.builder_completed === cursor.builder_revision
  )
}

const UPDATE = "UPDATE gambit_evaluation_cursor SET builder_revision=builder_revision+1"
const triggers = [
  ["run", "AFTER INSERT ON gambit_builder_runs", "project_key=NEW.project_key"],
  [
    "transition",
    "AFTER INSERT ON gambit_run_transitions",
    "project_key=(SELECT project_key FROM gambit_builder_runs WHERE id=NEW.run_id)",
  ],
  ...["host_session_state", "transcript_sessions", "transcript_measurements"].flatMap((table) =>
    ["INSERT", "UPDATE", "DELETE"].map((op) => {
      const row = op === "DELETE" ? "OLD" : "NEW"
      return [
        `${table}_${op}`,
        `AFTER ${op} ON ${table}`,
        `project_key IN (SELECT project_key FROM gambit_builder_runs WHERE session_id=${row}.session_id
          UNION SELECT project_key FROM gambit_builder_runs WHERE parent_session_id=${row}.session_id)`,
      ]
    }),
  ),
] as const

function ensureSweepTriggers(repository: TaskRepository) {
  const present = repository.read(
    (db) =>
      db
        .query<{ n: number }, []>(
          `SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND name GLOB 'gambit_sweep_*'`,
        )
        .get()!.n,
  )
  if (present >= triggers.length) return
  repository.atomic((db) => {
    db.exec(`CREATE INDEX IF NOT EXISTS gambit_builder_session ON gambit_builder_runs(session_id);
             CREATE INDEX IF NOT EXISTS gambit_builder_parent ON gambit_builder_runs(parent_session_id,project_key);`)
    for (const [key, event, condition] of triggers)
      db.exec(`CREATE TRIGGER IF NOT EXISTS gambit_sweep_${key} ${event}
        BEGIN ${UPDATE} WHERE ${condition}; END`)
    // A rebuilt dependency may have missed facts while its triggers were absent.
    db.exec(UPDATE)
  })
}

async function pricingStamp(readIndex: ManagedUsageIndexReader, signal: AbortSignal) {
  try {
    const price = await readIndex([], signal)
    return fingerprint([
      price.marketBasis ?? [price.index.indexID, price.index.pins],
      price.freshness,
    ])
  } catch {
    signal.throwIfAborted()
    return "price-unavailable"
  }
}

function startPage(repository: TaskRepository, projectKey: string, prices: string) {
  return repository.atomic((db) => {
    const current = state(db, projectKey)
    if (
      current?.builder_prices === prices &&
      current.builder_completed === current.builder_revision
    )
      return null
    if (current?.builder_after && current.builder_prices === prices) return current
    db.query(
      `INSERT INTO gambit_evaluation_cursor(project_key,builder_prices,builder_started) VALUES(?,?,0)
       ON CONFLICT(project_key) DO UPDATE SET builder_prices=excluded.builder_prices,
        builder_after=0,builder_started=builder_revision,builder_completed=-1`,
    ).run(projectKey, prices)
    return state(db, projectKey)!
  })
}

/** Budget: at most eight Builder runs and eight distinct parent operations,
 * plus one market-stamp read per tick. A durable cursor survives replacement.
 * Changes during a sweep dirty the generation without resetting its progress.
 */
export async function reconcileBuilderOverhead(
  repository: TaskRepository,
  projectKey: string,
  readIndex: ManagedUsageIndexReader,
  signal: AbortSignal,
  at: number,
) {
  ensureSweepTriggers(repository)
  const prices = await pricingStamp(readIndex, signal)
  const cursor = startPage(repository, projectKey, prices)
  if (!cursor) return true
  const page = await refreshBuilderSources(
    repository,
    projectKey,
    readIndex,
    signal,
    at,
    cursor.builder_after,
    prices,
  )
  await refreshBuilderReportSources(
    repository,
    projectKey,
    readIndex,
    signal,
    at,
    page.parents,
    prices,
  )
  return repository.atomic((db) => {
    db.query(
      `UPDATE gambit_evaluation_cursor SET builder_after=?,
       builder_completed=CASE WHEN ?=0 THEN builder_started ELSE builder_completed END
       WHERE project_key=? AND builder_started=? AND builder_prices=? AND builder_after=?`,
    ).run(page.next, page.next, projectKey, cursor.builder_started, prices, cursor.builder_after)
    return builderOverheadCurrent(db, projectKey)
  })
}

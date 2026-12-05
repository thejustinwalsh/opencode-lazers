import { assign, transition, setup, type SnapshotFrom } from "xstate"
import type { Database } from "bun:sqlite"

export type RoutedCompletionState =
  "awaiting_work" | "checking" | "awaiting_packet" | "judging" | "passed" | "failed"

export type RoutedCompletionEvent =
  | { type: "SUBMIT_WORK" }
  | { type: "CHECK_FAILED" }
  | { type: "CHECK_PASSED" }
  | { type: "CHECK_INTERRUPTED" }
  | { type: "JEV_INTERRUPTED" }
  | { type: "SUBMIT_PACKET"; packet?: string }
  | { type: "JEV_ACCEPTED" }
  | { type: "JEV_REQUESTED_REVISION" }
  | { type: "WORK_EDITED" }

/**
 * The staged completion protocol for one routed task turn.
 *
 * New routes persist this snapshot in runner_task_results.route_state. The
 * legacy native-result lifecycle remains available to admitted old routes.
 */
export const routedCompletionMachine = setup({
  types: {
    context: {} as { failures: number; failureLimit: number },
    input: {} as { failureLimit?: number } | undefined,
    events: {} as RoutedCompletionEvent,
  },
  actions: {
    countFailure: assign({ failures: ({ context }) => context.failures + 1 }),
  },
  guards: {
    reachesLimit: ({ context }) => context.failures + 1 >= context.failureLimit,
  },
}).createMachine({
  id: "lazers-routed-completion",
  initial: "awaiting_work",
  context: ({ input }) => ({ failures: 0, failureLimit: input?.failureLimit ?? 5 }),
  states: {
    awaiting_work: { on: { SUBMIT_WORK: "checking" } },
    checking: {
      on: {
        CHECK_FAILED: [
          { guard: "reachesLimit", actions: "countFailure", target: "failed" },
          { actions: "countFailure", target: "awaiting_work" },
        ],
        CHECK_PASSED: "awaiting_packet",
        CHECK_INTERRUPTED: "awaiting_work",
        WORK_EDITED: "awaiting_work",
      },
    },
    awaiting_packet: {
      on: { SUBMIT_PACKET: "judging", WORK_EDITED: "awaiting_work" },
    },
    judging: {
      on: {
        JEV_ACCEPTED: "passed",
        JEV_INTERRUPTED: "awaiting_packet",
        JEV_REQUESTED_REVISION: [
          { guard: "reachesLimit", actions: "countFailure", target: "passed" },
          { actions: "countFailure", target: "awaiting_packet" },
        ],
        WORK_EDITED: "awaiting_work",
      },
    },
    passed: { type: "final" },
    failed: { type: "final" },
  },
})

export type RoutedCompletionSnapshot = SnapshotFrom<typeof routedCompletionMachine>

/** Both adapters advance the same chart from the committed snapshot. */
export function advanceRoutedCompletion(
  row: Pick<RoutedCompletionRow, "route_state" | "failure_count" | "failure_limit">,
  event: RoutedCompletionEvent,
) {
  const previous = routedCompletionSnapshot(row)
  if (!previous.can(event))
    throw new Error(`Invalid completion transition ${row.route_state} → ${event.type}`)
  const [next] = transition(routedCompletionMachine, previous, event)
  return {
    routeState: next.value,
    failureCount: next.context.failures,
    failureLimit: next.context.failureLimit,
  }
}

export type RoutedCompletionRow = {
  assistant_id?: string | null
  call_id?: string | null
  result?: string | null
  verdict?: string | null
  route_state: RoutedCompletionState
  failure_count: number
  failure_limit: number
  packet: string | null
  jev_feedback: string | null
  jev_score: number | null
}

export function routedCompletionSnapshot(
  row?: Partial<RoutedCompletionRow>,
): RoutedCompletionSnapshot {
  return routedCompletionMachine.resolveState({
    value: row?.route_state ?? "awaiting_work",
    context: { failures: row?.failure_count ?? 0, failureLimit: row?.failure_limit ?? 5 },
  })
}

/** Add the durable fields to an existing database without rewriting old results. */
export function ensureRoutedCompletionColumns(db: Database) {
  const columns = new Set(
    db
      .query<{ name: string }, []>("PRAGMA table_info(runner_task_results)")
      .all()
      .map((column) => column.name),
  )
  if (!columns.has("verdict")) db.exec("ALTER TABLE runner_task_results ADD COLUMN verdict TEXT")
  if (!columns.has("route_state"))
    db.exec(
      "ALTER TABLE runner_task_results ADD COLUMN route_state TEXT NOT NULL DEFAULT 'awaiting_work'",
    )
  if (!columns.has("failure_count"))
    db.exec("ALTER TABLE runner_task_results ADD COLUMN failure_count INTEGER NOT NULL DEFAULT 0")
  if (!columns.has("failure_limit"))
    db.exec("ALTER TABLE runner_task_results ADD COLUMN failure_limit INTEGER NOT NULL DEFAULT 5")
  if (!columns.has("call_id")) db.exec("ALTER TABLE runner_task_results ADD COLUMN call_id TEXT")
  if (!columns.has("packet")) db.exec("ALTER TABLE runner_task_results ADD COLUMN packet TEXT")
  if (!columns.has("jev_feedback"))
    db.exec("ALTER TABLE runner_task_results ADD COLUMN jev_feedback TEXT")
  if (!columns.has("jev_score"))
    db.exec("ALTER TABLE runner_task_results ADD COLUMN jev_score REAL")
}

import { taskMachine } from "./machine.ts"
import { dispatchControlMachine } from "./dispatch-control-machine.ts"
import { architectSourceMachine } from "./architect-source-machine.ts"
import { architectContactMachine } from "./architect-contact-machine.ts"
import { dispatchPauseMachine } from "../projects/pause-machine.ts"
import { profileRevisionMachine } from "../projects/profile-machine.ts"
import type { Database } from "bun:sqlite"
import { createMachine, transition } from "xstate"

const planStates = {
  draft: { on: { running: "running", blocked: "blocked", cancelling: "cancelling" } },
  running: {
    on: {
      running: "running",
      blocked: "blocked",
      accepted: "accepted",
      cancelling: "cancelling",
    },
  },
  blocked: {
    on: {
      blocked: "blocked",
      running: "running",
      accepted: "accepted",
      cancelling: "cancelling",
    },
  },
  accepted: {
    on: {
      accepted: "accepted",
      running: "running",
      blocked: "blocked",
      cleaning: "cleaning",
      cancelling: "cancelling",
    },
  },
  cancelling: { on: { cancelled: "cancelled", blocked: "blocked", cancelling: "cancelling" } },
  cancelled: { on: { running: "running", blocked: "blocked", cancelled: "cancelled" } },
  failed: { on: { running: "running", blocked: "blocked", cancelling: "cancelling" } },
  cleaning: {
    on: {
      cancelling: "cancelling",
      "cleanup-blocked": "cleanup-blocked",
      integrated: "integrated",
      blocked: "blocked",
    },
  },
  "cleanup-blocked": {
    on: {
      "cleanup-blocked": "cleanup-blocked",
      cleaning: "cleaning",
      integrated: "integrated",
      blocked: "blocked",
      running: "running",
      cancelling: "cancelling",
    },
  },
  integrated: { type: "final" },
} as const

const planMachine = createMachine({
  id: "runner-plan",
  initial: "draft",
  states: planStates,
})

const attemptStates = {
  unknown: { on: { preparing: "preparing", failed: "failed", cancelled: "cancelled" } },
  preparing: {
    on: { preparing: "preparing", running: "running", failed: "failed", cancelled: "cancelled" },
  },
  running: {
    on: {
      preparing: "preparing",
      verifying: "verifying",
      accepted: "accepted",
      failed: "failed",
      cancelled: "cancelled",
    },
  },
  verifying: {
    on: {
      preparing: "preparing",
      accepted: "accepted",
      failed: "failed",
      cancelled: "cancelled",
    },
  },
  accepted: { on: { preparing: "preparing", accepted: "accepted" } },
  failed: { on: { preparing: "preparing" } },
  cancelled: { on: { preparing: "preparing", cancelled: "cancelled" } },
  exhausted: { on: { preparing: "preparing" } },
} as const

const attemptMachine = createMachine({
  id: "runner-attempt",
  initial: "preparing",
  states: attemptStates,
})

const effectStates = {
  intended: {
    on: { completed: "completed", uncertain: "uncertain", failed: "failed", held: "held" },
  },
  held: { on: { held: "held", intended: "intended", completed: "completed" } },
  // `reconcile` begins an uncertain effect again: it is observed, and run only where it is absent.
  uncertain: {
    on: { uncertain: "uncertain", completed: "completed", failed: "failed", intended: "intended" },
  },
  completed: { type: "final" },
  failed: { type: "final" },
} as const

const effectMachine = createMachine({
  id: "runner-effect",
  initial: "intended",
  states: effectStates,
})

function defineLifecycle(id: string, initial: string, edges: Record<string, readonly string[]>) {
  return createMachine({
    id,
    initial,
    states: Object.fromEntries(
      Object.entries(edges).map(([state, targets]) => [
        state,
        { on: Object.fromEntries([state, ...targets].map((target) => [target, target])) },
      ]),
    ),
  })
}

/**
 * A notice is queued until the Architect session's inbox holds it, then delivered.
 * A queued notice replaced by a newer outcome for the same plan, or one retired
 * before admission, ends superseded. Whether OpenCode later consumes it is not tracked.
 */
const outboxMachine = defineLifecycle("runner-outbox", "pending", {
  pending: ["delivered", "superseded"],
  delivered: [],
  superseded: [],
})
const renewalMachine = defineLifecycle("runner-architect-renewal", "creating", {
  creating: ["archiving", "deferred", "rolling-back"],
  archiving: ["committed", "recovering-input", "rolling-back", "deferred", "archive-failed"],
  "recovering-input": ["archiving", "rolling-back", "deferred", "archive-failed"],
  "rolling-back": ["deferred", "archive-failed"],
  committed: ["deferred"],
  deferred: ["creating"],
  "archive-failed": ["creating"],
})
const adoptionMachine = defineLifecycle("runner-adoption", "pending", {
  pending: ["task-checks", "combined-checks", "held", "accepted", "failed", "cancelled"],
  "task-checks": ["combined-checks", "held", "accepted", "failed", "cancelled"],
  "combined-checks": ["task-checks", "held", "accepted", "failed", "cancelled"],
  held: ["cancelled"],
  accepted: [],
  failed: [],
  cancelled: [],
})
/** One call: it passes (accepted), fails, or is cancelled with its plan. No hold, no resume. */
const retainedVerificationMachine = defineLifecycle("runner-retained-verification", "pending", {
  pending: ["task-checks", "failed", "cancelled"],
  "task-checks": ["accepted", "failed", "cancelled"],
  accepted: [],
  failed: [],
  cancelled: [],
})
const verificationResourceMachine = defineLifecycle("runner-verification-resource", "creating", {
  creating: ["active", "uncertain", "removed"],
  active: ["uncertain", "removed"],
  uncertain: ["active", "removed"],
  removed: ["creating"],
})
/** A check reads its candidate: an uncertain or outdated run is begun again (`intended`). */
const verificationCheckMachine = defineLifecycle("runner-verification-check", "intended", {
  intended: ["completed", "uncertain"],
  uncertain: ["completed", "intended"],
  completed: ["uncertain", "intended"],
})
const verificationCleanupMachine = defineLifecycle("runner-verification-cleanup", "pending", {
  pending: ["complete", "failed"],
  failed: ["complete"],
  complete: ["pending"],
})

/**
 * An Architect takes a task over from its worker. The worker is told and given a bounded window
 * to write its handoff, then stopped; the Architect continues in the same workspace through a
 * new attempt. Every state exits on an observable fact: the notice was sent (or the worker is
 * already stopped), the handoff was saved, the window passed, the worker went quiet.
 */
const takeoverMachine = defineLifecycle("runner-takeover", "notifying", {
  notifying: ["awaiting-handoff", "stopping", "cancelled"],
  "awaiting-handoff": ["stopping", "cancelled"],
  stopping: ["taken-over", "cancelled"],
  "taken-over": [],
  cancelled: [],
})

/**
 * A stored plan of task drafts. Every state exits to `tasked` ("just task it") and `abandoned`;
 * an edit in `ready` returns to `drafted`. `in-review` moves to `questions-open` only when every
 * run is terminal, which the review executor enforces, not the machine.
 */
const planningMachine = defineLifecycle("lazers-planning", "drafted", {
  drafted: ["in-review", "tasked", "abandoned"],
  "in-review": ["questions-open", "tasked", "abandoned"],
  "questions-open": ["in-review", "final-review", "tasked", "abandoned"],
  "final-review": ["ready", "tasked", "abandoned"],
  ready: ["drafted", "tasked", "abandoned"],
  tasked: [],
  abandoned: [],
})
/** One planning agent's attempt. It ends on the host's outcome or a lost session; a retry is a new run row. */
const planningRunMachine = defineLifecycle("lazers-planning-run", "starting", {
  starting: ["running", "failed", "cancelled"],
  running: ["reviewed", "failed", "cancelled"],
  reviewed: [],
  failed: [],
  cancelled: [],
})
/** Review discussions remain local annotations; resolving one has no task-workflow effect. */
const codeReviewDiscussionMachine = defineLifecycle("lazers-code-review-discussion", "open", {
  open: ["resolved"],
  resolved: ["open"],
})
/** A staged integration candidate is reviewed by a native Auditor, then released only by Architect judgment. */
const integrationReviewMachine = defineLifecycle("lazers-integration-review", "staged", {
  staged: ["queued", "starting", "failed"],
  queued: ["starting", "interrupted", "failed"],
  starting: ["queued", "reviewing", "uncertain", "interrupted", "failed"],
  reviewing: ["queued", "report-ready", "repair-needed", "uncertain", "interrupted"],
  uncertain: [
    "queued",
    "starting",
    "reviewing",
    "report-ready",
    "interrupted",
    "repair-needed",
    "failed",
  ],
  interrupted: [
    "queued",
    "starting",
    "reviewing",
    "report-ready",
    "repair-needed",
    "rejected",
    "failed",
  ],
  "report-ready": ["accepted", "repair-needed", "rejected", "reconciling", "starting"],
  "repair-needed": ["queued", "starting", "staged", "rejected", "interrupted"],
  rejected: ["queued", "starting", "staged", "repair-needed", "interrupted"],
  reconciling: ["accepted", "report-ready", "interrupted"],
  accepted: ["landed", "reconciling"],
  landed: [],
  failed: ["queued", "starting", "staged"],
})

const workspaceMachine = defineLifecycle("runner-verification-workspace", "unallocated", {
  unallocated: ["reserved", "owned", "uncertain", "removed"],
  reserved: ["owned", "uncertain", "removed"],
  owned: ["uncertain", "removed"],
  uncertain: ["owned", "removed"],
  removed: ["uncertain"],
})
const capacityMachine = defineLifecycle("runner-agent-admission", "queued", {
  queued: ["admitted", "cancelled", "released"],
  admitted: ["queued", "released", "cancelled"],
  released: ["queued", "admitted"],
  cancelled: ["queued", "admitted"],
})
/**
 * The integer-key migration of one history table (`runner_transitions`, `runner_progress`; see
 * `src/runner/identity-backfill.ts`). Every state exits on an observable fact: the paged backfill
 * passed the last row, the integer indexes exist, the text-id indexes are gone. The text columns
 * stay: they are what the triggers key new rows from and what the result columns show.
 */
const identityKeysMachine = defineLifecycle("lazers-identity-keys", "backfilling", {
  backfilling: ["indexing"],
  indexing: ["keyed"],
  keyed: ["text-retired"],
  "text-retired": [],
})
/**
 * A stored projection's readiness (`src/projections/`): its paged backfill walks the source rows
 * already written, then it is `ready` and only its dirty queue keeps it current. A generation bump
 * of its derivation sends it back to `backfilling`, which rewrites every row. Both states exit on
 * an observable fact: the backfill passed the last source row, or the stored generation is older
 * than the code's.
 */
const projectionMachine = defineLifecycle("lazers-projection", "backfilling", {
  backfilling: ["ready"],
  ready: ["backfilling"],
})
export const lifecycleMachines = {
  task: taskMachine,
  dispatch: dispatchControlMachine,
  source: architectSourceMachine,
  contact: architectContactMachine,
  pause: dispatchPauseMachine,
  profile: profileRevisionMachine,
  plan: planMachine,
  attempt: attemptMachine,
  effect: effectMachine,
  outbox: outboxMachine,
  renewal: renewalMachine,
  adoption: adoptionMachine,
  retained: retainedVerificationMachine,
  resource: verificationResourceMachine,
  check: verificationCheckMachine,
  cleanup: verificationCleanupMachine,
  workspace: workspaceMachine,
  takeover: takeoverMachine,
  planning: planningMachine,
  planningRun: planningRunMachine,
  discussion: codeReviewDiscussionMachine,
  integrationReview: integrationReviewMachine,
  capacity: capacityMachine,
  identityKeys: identityKeysMachine,
  projection: projectionMachine,
} as const

/** SQL invokes the same XState transition against the row's current persisted value. */
export function lifecycleTransition(domain: string, state: string, event: string): string {
  if (!Object.hasOwn(lifecycleMachines, domain))
    throw new Error(`Unknown runner lifecycle: ${domain}`)
  const machine = lifecycleMachines[domain as keyof typeof lifecycleMachines]
  const current = machine.resolveState({ value: state, context: {} })
  if (!current.can({ type: event })) {
    throw new Error(`Invalid ${domain} transition ${state} → ${event}`)
  }
  return transition(machine, current, { type: event })[0].value as string
}

const registered = new WeakSet<Database>()
export function registerLifecycleTransitions(db: Database) {
  if (registered.has(db)) return
  db.function("lz_runner_transition", (domain, state, event) => {
    if (typeof domain !== "string" || typeof state !== "string" || typeof event !== "string")
      throw new Error("Runner transition requires a domain, state and event")
    return lifecycleTransition(domain, state, event)
  })
  registered.add(db)
}

export type PlanningState =
  "drafted" | "in-review" | "questions-open" | "final-review" | "ready" | "tasked" | "abandoned"
export type PlanningRunState = "starting" | "running" | "reviewed" | "failed" | "cancelled"
export type PlanLifecycleState = keyof typeof planStates
/** Every plan state, for a read that names the states it does not want. */
export const planStateNames = Object.keys(planStates) as PlanLifecycleState[]
export type AttemptLifecycleState = keyof typeof attemptStates
export type EffectLifecycleState = keyof typeof effectStates

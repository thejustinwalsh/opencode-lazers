import { taskMachine } from "./machine.ts"
import { dispatchControlMachine } from "./dispatch-control-machine.ts"
import { architectSourceMachine } from "./architect-source-machine.ts"
import { architectContactMachine } from "./architect-contact-machine.ts"
import { dispatchPauseMachine } from "../projects/pause-machine.ts"
import { profileRevisionMachine } from "../projects/profile-machine.ts"
import type { Database } from "bun:sqlite"
import { createMachine, transition } from "xstate"

import { planMachine, type PlanLifecycleState } from "./plan-machine.ts"
export type { PlanLifecycleState } from "./plan-machine.ts"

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
/** A native Gambit Builder execution, including durable deferral and cancellation boundaries. */
const gambitRunMachine = defineLifecycle("lazers-gambit-run", "queued", {
  queued: [
    "waiting-capacity",
    "deferred-no-parent",
    "failed",
    "cancelled",
    "completed",
    "cancelling",
  ],
  "waiting-capacity": [
    "waiting-capacity",
    "creating",
    "deferred-no-parent",
    "failed",
    "cancelled",
    "cancelling",
  ],
  "deferred-no-parent": ["queued", "cancelled"],
  creating: ["running", "deferred-no-parent", "partial", "failed", "cancelling", "cancelled"],
  running: ["running", "completed", "partial", "failed", "cancelling"],
  cancelling: ["cancelled", "partial", "failed"],
  partial: ["queued", "cancelled"],
  failed: ["queued", "cancelled"],
  cancelled: ["queued"],
  completed: [],
})
/** An immutable guidance revision, eligible only after observed evaluation promotes it. */
const gambitRevisionMachine = defineLifecycle("lazers-gambit-revision", "candidate", {
  candidate: ["active", "retired"],
  active: ["candidate", "retired"],
  retired: [],
})
/** Review discussions remain local annotations; resolving one has no task-workflow effect. */
const codeReviewDiscussionMachine = defineLifecycle("lazers-code-review-discussion", "open", {
  open: ["resolved"],
  resolved: ["open"],
})
/**
 * A staged integration candidate and its native Auditor rounds. A round ends with its typed report
 * or by stopping; the Architect's recorded integration lands a complete report. Capacity waits,
 * prompt delivery and worktree creation are facts of their own rows, not states.
 */
const integrationReviewMachine = defineLifecycle("lazers-integration-review", "staged", {
  staged: ["running", "rejected", "superseded"],
  running: ["reported", "stopped", "rejected", "superseded"],
  reported: ["running", "rejected", "superseded", "landed"],
  stopped: ["running", "reported", "rejected", "superseded"],
  rejected: ["running", "superseded"],
  superseded: [],
  landed: [],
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
/** An Automata's schedule. A paused or archived one has no next occurrence; resuming counts from now. */
const automataMachine = defineLifecycle("lazers-automata", "active", {
  active: ["paused", "archived"],
  paused: ["active", "archived"],
  archived: ["paused"],
})
/**
 * One occurrence of an Automata. Every open state exits on a native fact: the session and prompt
 * were admitted, the turn went busy or idle, a permission or form opened or closed, the session is
 * gone. An interrupted run is still watched, because the host or the person can continue its turn;
 * the next occurrence ends it. `stopping` is a person's stop, recorded before the session is
 * touched; it ends once the host reports the session idle or gone.
 */
const automataRunMachine = defineLifecycle("lazers-automata-run", "queued", {
  queued: ["launching", "skipped", "failed", "stopping"],
  launching: ["running", "failed", "stopping"],
  running: ["waiting", "interrupted", "succeeded", "failed", "stopping"],
  waiting: ["running", "interrupted", "succeeded", "failed", "stopping"],
  interrupted: ["running", "waiting", "succeeded", "failed", "stopping"],
  stopping: ["cancelled"],
  succeeded: [],
  failed: [],
  cancelled: [],
  skipped: [],
})
/**
 * The folder a run owns. It is removed once the run ended, nothing unsaved is left in it and no plan
 * or task the run produced is open. `discarding` is a person's request to delete it with whatever it
 * holds, kept until it is done.
 */
const automataLocationMachine = defineLifecycle("lazers-automata-location", "creating", {
  creating: ["active", "discarding", "removed"],
  active: ["retained", "discarding", "removed"],
  retained: ["discarding", "removed"],
  discarding: ["removed"],
  removed: [],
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
  gambitRun: gambitRunMachine,
  gambitRevision: gambitRevisionMachine,
  discussion: codeReviewDiscussionMachine,
  integrationReview: integrationReviewMachine,
  capacity: capacityMachine,
  identityKeys: identityKeysMachine,
  projection: projectionMachine,
  automata: automataMachine,
  automataRun: automataRunMachine,
  automataLocation: automataLocationMachine,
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
/** Every plan state, for a read that names the states it does not want. */
export const planStateNames = Object.keys(planMachine.config.states!) as PlanLifecycleState[]
export type AutomataState = "active" | "paused" | "archived"
export type AutomataRunState =
  | "queued"
  | "launching"
  | "running"
  | "waiting"
  | "interrupted"
  | "stopping"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "skipped"
export type AutomataLocationState = "creating" | "active" | "retained" | "discarding" | "removed"
export type AttemptLifecycleState = keyof typeof attemptStates
export type EffectLifecycleState = keyof typeof effectStates

import type { Database } from "bun:sqlite"
import { lifecycleTransition, taskPhaseStates, type TaskPhase } from "./lifecycle-machines.ts"
import type { AttemptRow, RunnerStore } from "./store.ts"

export type { TaskPhase } from "./lifecycle-machines.ts"
export { taskPhaseAction } from "./lifecycle-machines.ts"
export { taskPhaseRecipient } from "./lifecycle-machines.ts"
type Assignment = {
  task_id: string
  plan_id: string
  phase: TaskPhase
  operation_id: string | null
  session_id: string | null
}

const sqlStates = (states: readonly TaskPhase[]) => states.map((state) => `'${state}'`).join(",")
const runningOwnedStates = sqlStates(
  taskPhaseStates((policy) => policy.suppressRunningWake && !policy.requiresCompletionTool),
)
const completionToolStates = sqlStates(
  taskPhaseStates((policy) => policy.suppressRunningWake && policy.requiresCompletionTool === true),
)
const ownedStates = sqlStates(taskPhaseStates((policy) => policy.suppressArchitectWake))
const settlementStates = sqlStates(taskPhaseStates((policy) => policy.wake === "settlement"))
export function taskPhase(db: Database, taskID: string) {
  return db
    .query<Assignment, [string]>(
      "SELECT task_id,plan_id,phase,operation_id,session_id FROM runner_task_phases WHERE task_id=?",
    )
    .get(taskID)
}

/** Only an older Implementor without a completion tool uses the detector's wake path. */
export function legacyConcernWorkerActive(
  store: RunnerStore,
  plan: { id: string; state: string },
  taskID: string | null | undefined,
  operationID: string | null | undefined,
): boolean {
  if (plan.state !== "running" || !taskID || !operationID) return false
  return store.read((db) =>
    Boolean(
      db
        .query(
          `SELECT 1 FROM runner_task_phases phase
     JOIN runner_attempts a ON a.id=phase.operation_id AND a.task_id=phase.task_id
       AND a.plan_id=phase.plan_id AND a.session_id=phase.session_id
     JOIN runner_plans p ON p.id=a.plan_id
     WHERE phase.plan_id=? AND phase.task_id=? AND phase.operation_id=?
       AND phase.phase='implementation' AND a.state='running' AND p.state='running'
       AND json_extract(a.policy,'$.completionTool') IS NULL
       AND json_extract(a.policy,'$.takeover') IS NULL
       AND coalesce(json_extract(a.policy,'$.agent'),json_extract(p.body,'$.workerAgent'),'lazers-implementor') IN ('implementor','lazers-implementor')
     LIMIT 1`,
        )
        .get(plan.id, taskID, operationID),
    ),
  )
}

/** A native worker or a runtime check can advance only its own current assignment.
 * A takeover's synthetic attempt session resolves to its Architect in the phase row. */
export function attemptPhase(store: RunnerStore, attempt: AttemptRow) {
  const assignment = store.read((db) => taskPhase(db, attempt.task_id))
  if (assignment?.operation_id !== attempt.id || assignment.plan_id !== attempt.plan_id) return
  if (
    assignment.session_id !== attempt.session_id &&
    !store.read((db) =>
      db
        .query(
          "SELECT 1 FROM runner_takeovers WHERE 'lazers-takeover:' || id=? AND task_id=? AND architect_session_id=?",
        )
        .get(attempt.session_id, attempt.task_id, assignment.session_id),
    )
  )
    return
  return assignment.phase
}

/** A claim and the operation it admits are committed by the caller in one SQLite transaction. */
export function assignTaskPhase(
  db: Database,
  planID: string,
  taskID: string,
  phase: TaskPhase,
  operation: string,
  session: string | null,
) {
  const current = taskPhase(db, taskID)
  if (
    current &&
    current.operation_id !== operation &&
    !["available", "decision"].includes(current.phase)
  )
    throw new Error(
      `Task ${taskID} is in ${current.phase} with ${current.operation_id}; wait for that assignment to settle`,
    )
  const next = lifecycleTransition("taskPhase", current?.phase ?? "available", phase)
  db.query(
    `INSERT INTO runner_task_phases(task_id,plan_id,phase,operation_id,session_id) VALUES(?,?,?,?,?)
    ON CONFLICT(task_id) DO UPDATE SET plan_id=excluded.plan_id,phase=excluded.phase,operation_id=excluded.operation_id,session_id=excluded.session_id`,
  ).run(taskID, planID, next, operation, session)
}
export function releaseTaskPhase(db: Database, operation: string) {
  db.query(
    `UPDATE runner_task_phases SET phase=lz_runner_transition('taskPhase',phase,'available'),operation_id=NULL,session_id=NULL WHERE operation_id=?`,
  ).run(operation)
}

/** True when a phase already owns the work this generic reminder would ask about. */
export function phaseOwnsNextAction(
  store: RunnerStore,
  plan: { id: string; state: string },
  taskID?: string,
) {
  if (
    plan.state === "blocked" &&
    store.read((db) =>
      db
        .query(
          `SELECT 1 FROM runner_plans p JOIN runner_task_phases a ON a.plan_id=p.id
      AND a.operation_id=json_extract(p.wait_context,'$.attemptID')
     WHERE p.id=? AND json_extract(p.wait_context,'$.kind')='worker-background'
       AND a.phase='implementation' AND (?2 IS NULL OR a.task_id=?2)`,
        )
        .get(plan.id, taskID ?? null),
    )
  )
    return true
  if (plan.state === "cleanup-blocked" && !taskID) {
    // Cleanup can have independent human-actionable blockers beside a draining
    // Auditor. Every pending removal must agree before suppressing a plan wake.
    return store.read((db) =>
      Boolean(
        db
          .query(
            `SELECT 1 FROM runner_effects WHERE plan_id=? AND kind='worktree-remove'
      AND state NOT IN ('completed','failed') GROUP BY plan_id
      HAVING min(CASE WHEN json_valid(receipt) THEN coalesce(json_extract(receipt,'$.liveBlocker')=1 AND json_extract(receipt,'$.maintenance.kind')='superseded-review',0) ELSE 0 END)=1`,
          )
          .get(plan.id),
      ),
    )
  }
  // A task-specific wake can seek SQLite's task_id primary key. Keep the plan-wide query
  // separate so SQLite can use the plan/phase index when no task was specified.
  const taskClause = taskID === undefined ? "" : " AND a.task_id=?2"
  const args: [string] | [string, string] = taskID === undefined ? [plan.id] : [plan.id, taskID]
  // A managed worker keeps its turn between native requests. A quiet session
  // and an expired timer cannot make its task eligible for an Architect wake.
  if (
    plan.state === "running" &&
    store.read((db) =>
      db
        .query(
          `SELECT 1 FROM runner_task_phases a LEFT JOIN runner_attempts w ON w.id=a.operation_id
     WHERE a.plan_id=?1${taskClause}
       AND (a.phase IN (${runningOwnedStates})
         OR (a.phase IN (${completionToolStates}) AND json_extract(w.policy,'$.completionTool') IS NOT NULL))
     LIMIT 1`,
        )
        .get(...args),
    )
  )
    return true
  if (!taskID && !["accepted", "cleanup-blocked"].includes(plan.state)) return false
  return store.read((db) => {
    const assignment = db
      .query<{ phase: TaskPhase }, typeof args>(
        `SELECT phase FROM runner_task_phases a WHERE a.plan_id=?1${taskClause}
         AND phase IN (${ownedStates})
         ORDER BY phase='decision' LIMIT 1`,
      )
      .get(...args)
    if (!assignment) return false
    if (taskID || assignment.phase !== "decision") return true
    // A decision on one task cannot land the combined plan candidate.
    return Boolean(
      db
        .query(
          `SELECT 1 FROM runner_task_phases a
      JOIN runner_integration_reviews r ON r.id=a.operation_id
      WHERE a.plan_id=? AND a.phase='decision' AND r.scope='plan' LIMIT 1`,
        )
        .get(plan.id),
    )
  })
}

/** Reservations and dependencies already have a scheduler wake when their holder settles. */
export function queueWaitHasPhaseOwner(
  store: RunnerStore,
  wait: { state?: string; reservationTaskIDs?: string[]; prerequisitePlanIDs?: string[] },
) {
  if (wait.state) return false // an explicit takeover or queue decision
  return (
    (wait.reservationTaskIDs ?? []).some((id) => {
      const holder = store.read((db) => taskPhase(db, id))
      const plan = holder && store.planStatus(holder.plan_id)
      return plan && phaseOwnsNextAction(store, plan, id)
    }) ||
    (wait.prerequisitePlanIDs ?? []).some((id) => {
      const plan = store.planStatus(id)
      return plan && phaseOwnsNextAction(store, plan)
    })
  )
}

/** Only review operations waiting on native settlement are visited by the scheduler. */
export function* unsettledReviewIDs(store: RunnerStore) {
  let after = ""
  for (;;) {
    const page = store.read((db) =>
      db
        .query<{ operation_id: string }, [string, string]>(
          `SELECT DISTINCT phase.operation_id FROM runner_task_phases phase JOIN runner_plans p ON p.id=phase.plan_id
       WHERE p.project_directory=? AND phase.phase IN (${settlementStates}) AND phase.operation_id>?
       ORDER BY phase.operation_id LIMIT 64`,
        )
        .all(store.repository.projectDirectory, after),
    )
    for (const row of page) {
      after = row.operation_id
      yield after
    }
    if (page.length < 64) return
  }
}
export function installTaskPhases(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS runner_task_phases(
    task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    plan_id TEXT NOT NULL REFERENCES runner_plans(id) ON DELETE CASCADE,
    phase TEXT NOT NULL,operation_id TEXT,session_id TEXT
  );
  CREATE INDEX IF NOT EXISTS runner_task_phases_session ON runner_task_phases(session_id) WHERE session_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS runner_task_phases_plan ON runner_task_phases(plan_id,phase);
  CREATE INDEX IF NOT EXISTS runner_task_phases_operation ON runner_task_phases(operation_id);
  CREATE TABLE IF NOT EXISTS runner_task_phase_returns(
    task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    plan_id TEXT NOT NULL REFERENCES runner_plans(id) ON DELETE CASCADE,
    check_id TEXT NOT NULL, phase TEXT NOT NULL, operation_id TEXT NOT NULL, session_id TEXT
  );
  CREATE INDEX IF NOT EXISTS runner_task_phase_returns_operation ON runner_task_phase_returns(operation_id);
  CREATE TRIGGER IF NOT EXISTS runner_task_phase_save_return AFTER UPDATE OF phase ON runner_task_phases
    WHEN NEW.phase IN ('verification','combinedChecks') AND OLD.phase IN ('decision','implementation','checks')
    BEGIN INSERT INTO runner_task_phase_returns(task_id,plan_id,check_id,phase,operation_id,session_id)
      VALUES(OLD.task_id,OLD.plan_id,NEW.operation_id,OLD.phase,OLD.operation_id,OLD.session_id); END;
  CREATE TRIGGER IF NOT EXISTS runner_task_phase_return AFTER UPDATE OF phase ON runner_task_phases
    WHEN OLD.phase IN ('verification','combinedChecks') AND NEW.phase='available'
    BEGIN
      UPDATE runner_task_phases SET
        (plan_id,phase,operation_id,session_id)=(SELECT plan_id,lz_runner_transition('taskPhase','available',phase),operation_id,session_id
          FROM runner_task_phase_returns WHERE task_id=NEW.task_id AND check_id=OLD.operation_id)
        WHERE task_id=NEW.task_id AND EXISTS(SELECT 1 FROM runner_task_phase_returns r JOIN runner_plans p ON p.id=r.plan_id
          WHERE r.task_id=NEW.task_id AND r.check_id=OLD.operation_id AND p.state NOT IN ('cancelled','integrated'));
      DELETE FROM runner_task_phase_returns WHERE task_id=NEW.task_id AND check_id=OLD.operation_id;
    END;
  CREATE TRIGGER IF NOT EXISTS runner_task_phase_retire_attempt_return AFTER UPDATE OF state ON runner_attempts
    WHEN NEW.state IN ('accepted','failed','cancelled','exhausted')
    BEGIN DELETE FROM runner_task_phase_returns WHERE operation_id=NEW.id; END;
    CREATE TRIGGER IF NOT EXISTS runner_task_phase_plan_changed AFTER UPDATE OF state ON runner_plans
    WHEN NEW.state <> OLD.state
    BEGIN UPDATE runner_task_phases SET phase=lz_runner_transition('taskPhase',phase,'available'),operation_id=NULL,session_id=NULL
      WHERE plan_id=NEW.id AND ((phase='combinedChecks' AND NEW.state<>'running') OR (phase='cleanup' AND NEW.state<>'cleanup-blocked')); END;
  `)
  db.exec(`CREATE TRIGGER IF NOT EXISTS runner_task_phase_task_added AFTER INSERT ON runner_nodes
    BEGIN INSERT INTO runner_task_phases(task_id,plan_id,phase) VALUES(NEW.task_id,NEW.plan_id,'available')
      ON CONFLICT(task_id) DO UPDATE SET plan_id=NEW.plan_id WHERE phase='available'; END;`)
  // Attempts supply native identity. A terminal node ends execution even if its historical
  // attempt is still being reconciled. Keep every admission path on the same machine.
  const active = "NEW.state IN ('preparing','running','verifying')"
  const next =
    "CASE NEW.state WHEN 'preparing' THEN 'assigned' WHEN 'verifying' THEN 'checks' ELSE 'implementation' END"
  const session =
    "COALESCE((SELECT architect_session_id FROM runner_takeovers WHERE id=substr(NEW.session_id,length('lazers-takeover:')+1) AND NEW.session_id LIKE 'lazers-takeover:%' AND task_id=NEW.task_id LIMIT 1),NEW.session_id)"
  for (const [suffix, event] of [
    ["created", "INSERT"],
    ["changed", "UPDATE OF state,session_id"],
  ]) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS runner_task_phase_attempt_${suffix} AFTER ${event} ON runner_attempts
      WHEN ${active}
      BEGIN
        SELECT RAISE(ABORT,'Task has another active phase assignment') WHERE EXISTS (
          SELECT 1 FROM runner_task_phases WHERE task_id=NEW.task_id AND operation_id IS NOT NEW.id AND phase NOT IN ('available','decision'));
        INSERT INTO runner_task_phases(task_id,plan_id,phase,operation_id,session_id)
          VALUES(NEW.task_id,NEW.plan_id,lz_runner_transition('taskPhase','available',${next}),NEW.id,${session})
          ON CONFLICT(task_id) DO UPDATE SET plan_id=NEW.plan_id,
          phase=lz_runner_transition('taskPhase',phase,${next}),operation_id=NEW.id,session_id=excluded.session_id;
      END;`)
  }
  db.exec(`CREATE TRIGGER IF NOT EXISTS runner_task_phase_attempt_done AFTER UPDATE OF state ON runner_attempts
    WHEN NEW.state IN ('accepted','failed','cancelled','exhausted')
    BEGIN UPDATE runner_task_phases SET phase=lz_runner_transition('taskPhase',phase,'available'),operation_id=NULL,session_id=NULL
      WHERE task_id=NEW.task_id AND operation_id=NEW.id; END;
    CREATE TRIGGER IF NOT EXISTS runner_task_phase_node_done AFTER UPDATE OF state ON runner_nodes
    WHEN NEW.state IN ('blocked','accepted','cancelled','failed','exhausted','incorporated')
    BEGIN UPDATE runner_task_phases SET phase=lz_runner_transition('taskPhase',phase,'available'),operation_id=NULL,session_id=NULL
      WHERE task_id=NEW.task_id AND plan_id=NEW.plan_id AND phase IN ('assigned','implementation','checks'); END;
    INSERT OR IGNORE INTO runner_task_phases(task_id,plan_id,phase,operation_id,session_id)
    SELECT a.task_id,a.plan_id,CASE a.state WHEN 'preparing' THEN 'assigned' WHEN 'verifying' THEN 'checks' ELSE 'implementation' END,a.id,a.session_id
    FROM runner_task_bindings a JOIN runner_nodes n ON n.plan_id=a.plan_id AND n.task_id=a.task_id
    WHERE a.state IN ('preparing','running','verifying') AND n.state IN ('ready','running','verifying');`)
  const exists = (name: string) =>
    db.query("SELECT 1 FROM sqlite_master WHERE name=? AND type='table'").get(name)
  installCheckPhaseBinding(db, "runner_adoptions", ["held", "accepted", "failed", "cancelled"])
  db.exec(`INSERT OR IGNORE INTO runner_task_phases(task_id,plan_id,phase,operation_id,session_id)
    SELECT task_id,plan_id,'verification',id,NULL FROM runner_adoptions WHERE state IN ('pending','task-checks','combined-checks')`)
  if (exists("runner_retained_verifications")) {
    // Replace the generation-28 admission trigger once, inside the schema migration.
    db.exec("DROP TRIGGER IF EXISTS runner_retained_verifications_phase_start")
    installVerificationPhaseBinding(db)
    db.exec(`UPDATE runner_task_phases SET phase=lz_runner_transition('taskPhase',phase,'verification'),
      operation_id=v.id,session_id=NULL FROM runner_retained_verifications v
      WHERE runner_task_phases.task_id=v.task_id AND v.state IN ('pending','task-checks')
        AND ${retainedSourceBinding("v", "runner_task_phases")}`)
  }
  if (exists("runner_retained_verifications"))
    db.exec(`INSERT OR IGNORE INTO runner_task_phases(task_id,plan_id,phase,operation_id,session_id)
      SELECT task_id,plan_id,'verification',id,NULL FROM runner_retained_verifications WHERE state IN ('pending','task-checks')`)
  db.exec(`CREATE TABLE IF NOT EXISTS runner_phase_upgrade_reviews(
    review_id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES runner_plans(id) ON DELETE CASCADE
  )`)
  if (exists("runner_integration_reviews")) queueUpgradeReviews(db)
  db.exec(`INSERT OR IGNORE INTO runner_task_phases(task_id,plan_id,phase)
    SELECT task_id,plan_id,'available' FROM runner_nodes ORDER BY rowid DESC`)
}

/** Retained checks have their own installer and can also run in standalone verification databases. */
export function installVerificationPhaseBinding(db: Database) {
  if (
    !db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runner_task_phases'").get()
  )
    return
  installCheckPhaseBinding(db, "runner_retained_verifications", ["accepted", "failed", "cancelled"])
}

// A retained check may take over only its own previously admitted worker.
function retainedSourceBinding(check: string, owner: string) {
  return `${owner}.phase IN ('implementation','checks') AND ${owner}.plan_id=${check}.plan_id
    AND ${owner}.operation_id=json_extract(${check}.payload,'$.attemptID')
    AND ${owner}.session_id=json_extract(${check}.payload,'$.originalSessionID')`
}

function installCheckPhaseBinding(
  db: Database,
  table: "runner_adoptions" | "runner_retained_verifications",
  terminal: string[],
) {
  db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_phase_start AFTER INSERT ON ${table}
    WHEN NEW.state IN ('pending','task-checks','combined-checks')
    BEGIN
      SELECT RAISE(ABORT,'Task already has an active execution phase') WHERE EXISTS
        (SELECT 1 FROM runner_task_phases WHERE task_id=NEW.task_id AND phase NOT IN ('available','decision')
         ${table === "runner_retained_verifications" ? `AND NOT coalesce((${retainedSourceBinding("NEW", "runner_task_phases")}),0)` : ""});
      INSERT INTO runner_task_phases(task_id,plan_id,phase,operation_id,session_id)
      VALUES(NEW.task_id,NEW.plan_id,lz_runner_transition('taskPhase','available','verification'),NEW.id,NULL)
      ON CONFLICT(task_id) DO UPDATE SET plan_id=NEW.plan_id,phase=lz_runner_transition('taskPhase',phase,'verification'),operation_id=NEW.id,session_id=NULL;
    END;
    CREATE TRIGGER IF NOT EXISTS ${table}_phase_done AFTER UPDATE OF state ON ${table}
    WHEN NEW.state IN (${terminal.map((state) => `'${state}'`).join(",")})
    BEGIN UPDATE runner_task_phases SET phase=lz_runner_transition('taskPhase',phase,'available'),operation_id=NULL,session_id=NULL
      WHERE operation_id=NEW.id AND phase='verification'; END;`)
}

// An upgrade may find a review and a check already in flight for the same task. Keep
// the review and any submitted report. Its scheduler pass acquires all participants
// together after the older check releases them, before sending any further input.
export function queueUpgradeReviews(db: Database) {
  if (
    !db.query("SELECT 1 FROM sqlite_master WHERE name='runner_phase_upgrade_reviews'").get() ||
    !db
      .query(
        "SELECT 1 FROM pragma_table_info('runner_integration_reviews') WHERE name='architect_session_id'",
      )
      .get()
  )
    return
  db.exec(`INSERT OR IGNORE INTO runner_phase_upgrade_reviews(review_id,plan_id)
    SELECT r.id,r.plan_id FROM runner_integration_reviews r JOIN runner_plans p ON p.id=r.plan_id
    WHERE r.state IN ('running','reported','stopped') AND p.state NOT IN ('integrated','cancelled')
      AND EXISTS (SELECT 1 FROM json_each(r.task_ids_json) t WHERE NOT EXISTS
        (SELECT 1 FROM runner_task_phases a WHERE a.task_id=t.value AND a.operation_id=r.id))`)
}

export function acquireCheckPhase(
  db: Database,
  planID: string,
  taskID: string,
  operationID: string,
) {
  const owner = taskPhase(db, taskID)
  if (owner?.operation_id === operationID) return owner.phase === "verification"
  if (owner && owner.phase !== "available") return false
  assignTaskPhase(db, planID, taskID, "verification", operationID, null)
  return true
}

import type { Database } from "bun:sqlite"
import { schemaModules } from "../../database-schema.ts"
import type { TaskRepository } from "../../storage.ts"
import type { TaskRuntime } from "../runtime.ts"
import { WORKTREE_CLEANUP_FALLBACK_MS, errorText } from "../runtime-helpers.ts"
import { attemptWorkerAgent } from "../worker-agent.ts"

const terminal = "('accepted','failed','cancelled')"
const eligible = `p.state='integrated' AND a.state IN ${terminal}`

export function installSessionRetirement(repository: TaskRepository) {
  const module = schemaModules["worker-session-retirement"]
  repository.installSchema("worker-session-retirement", module.generation, module.tables, (db) => {
    db.exec(`
      CREATE TABLE runner_session_retirements (
        attempt_id TEXT PRIMARY KEY REFERENCES runner_attempts(id) ON DELETE CASCADE,
        project_directory TEXT NOT NULL, due_at INTEGER NOT NULL DEFAULT 0, reason TEXT
      );
      CREATE INDEX runner_session_retirements_due ON runner_session_retirements(project_directory,due_at,attempt_id);
      CREATE TRIGGER runner_session_retire_on_integration AFTER UPDATE OF state ON runner_plans
      WHEN NEW.state='integrated' AND OLD.state<>NEW.state BEGIN
        INSERT OR IGNORE INTO runner_session_retirements(attempt_id,project_directory)
        SELECT id,NEW.project_directory FROM runner_attempts WHERE plan_id=NEW.id AND state IN ${terminal};
      END;
      INSERT INTO runner_session_retirements(attempt_id,project_directory)
      SELECT a.id,p.project_directory FROM runner_plans p JOIN runner_attempts a ON a.plan_id=p.id WHERE ${eligible};
    `)
  })
}

type Runtime = Pick<TaskRuntime, "host" | "directory" | "projectID" | "store" | "owner">

function retiredWorker(db: Database, project: string, attempt: string) {
  return db
    .query<
      { sessionID: string; workspace: string; policy: string; body: string },
      [string, string]
    >(
      `
    SELECT a.session_id AS sessionID,a.workspace,a.policy,p.body
    FROM runner_attempts a JOIN runner_plans p ON p.id=a.plan_id
    WHERE a.id=?1 AND p.project_directory=?2 AND ${eligible}
      AND NOT EXISTS (SELECT 1 FROM runner_task_phases phase
        WHERE phase.phase<>'available' AND phase.session_id=a.session_id)
      AND NOT EXISTS (SELECT 1 FROM runner_plans owner WHERE owner.project_directory=?2 AND owner.owner=a.session_id)
  `,
    )
    .get(attempt, project)
}

export async function retireNextWorkerSession(runtime: Runtime, fence: number, now: number) {
  if (!runtime.host.retireIntegratedWorker) return
  const { store, owner, directory } = runtime
  const next = store.read((db) =>
    db
      .query<{ attempt_id: string; due_at: number }, [string]>(
        "SELECT attempt_id,due_at FROM runner_session_retirements WHERE project_directory=? ORDER BY due_at,attempt_id LIMIT 1",
      )
      .get(directory),
  )
  if (!next) return
  if (next.due_at > now) return next.due_at - now
  const current = () =>
    store.fenced(owner, fence, (db) => retiredWorker(db, directory, next.attempt_id))
  const candidate = current()
  try {
    if (!candidate)
      throw new Error("Attempt has a current assignment or its plan is no longer integrated")
    const agentID = attemptWorkerAgent(candidate.policy, candidate.body)
    if (!agentID || agentID === "architect")
      throw new Error("Recorded attempt does not identify a worker")
    const session = await runtime.host.session(candidate.sessionID)
    if (session && !session.archived)
      await runtime.host.retireIntegratedWorker({
        projectID: runtime.projectID,
        attemptID: next.attempt_id,
        agentID,
        sessionID: candidate.sessionID,
        workspace: candidate.workspace,
        stillRetired: () => {
          const row = current()
          return (
            row?.sessionID === candidate.sessionID &&
            row.workspace === candidate.workspace &&
            attemptWorkerAgent(row.policy, row.body) === agentID
          )
        },
      })
    store.fencedAtomic(owner, fence, (db) => {
      if (!retiredWorker(db, directory, next.attempt_id))
        throw new Error("Worker has a current task assignment")
      store.forgetDispatchSession(candidate.sessionID)
      db.query("DELETE FROM runner_session_retirements WHERE attempt_id=?").run(next.attempt_id)
    })
  } catch (error) {
    store.fencedAtomic(owner, fence, (db) =>
      db
        .query("UPDATE runner_session_retirements SET due_at=?,reason=? WHERE attempt_id=?")
        .run(now + WORKTREE_CLEANUP_FALLBACK_MS, errorText(error), next.attempt_id),
    )
  }
  return 1000
}

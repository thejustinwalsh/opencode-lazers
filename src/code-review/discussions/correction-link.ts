import type { Database } from "bun:sqlite"

type CorrectionRoot = { rootTaskID: string; relation: "linked" | "independent" | "unreviewed" }
type CorrectionStep =
  | { kind: "root"; rootTaskID: string; relation: CorrectionRoot["relation"] }
  | { kind: "parent"; taskID: string; relation: CorrectionRoot["relation"] }

function requireTask(db: Database, projectDirectory: string, taskID: string): void {
  const exists = db
    .query<{ present: number }, [string, string]>(
      "SELECT 1 AS present FROM tasks WHERE project_directory=? AND id=?",
    )
    .get(projectDirectory, taskID)
  if (!exists) throw new Error("Correction task is unavailable in this project")
}

function requireCorrectionAuthority(db: Database): void {
  const table = db
    .query<{ present: number }, []>(
      "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='task_corrections'",
    )
    .get()
  if (!table) throw new Error("Task correction authority is unavailable")
}

function correctionStep(
  db: Database,
  projectDirectory: string,
  originalTaskID: string,
  currentTaskID: string,
  currentRelation: CorrectionRoot["relation"],
): CorrectionStep {
  const row = db
    .query<{ original_task_id: string | null }, [string, string]>(
      `SELECT original_task_id FROM task_corrections
       WHERE project_directory=? AND task_id=? ORDER BY revision DESC LIMIT 1`,
    )
    .get(projectDirectory, currentTaskID)
  if (!row) return { kind: "root", rootTaskID: currentTaskID, relation: currentRelation }
  const relation =
    currentTaskID === originalTaskID
      ? row.original_task_id
        ? "linked"
        : "independent"
      : currentRelation
  if (!row.original_task_id) return { kind: "root", rootTaskID: currentTaskID, relation }
  requireTask(db, projectDirectory, row.original_task_id)
  return { kind: "parent", taskID: row.original_task_id, relation }
}

/** The thread link is navigation only; the directed correction authority remains lz-correct-task. */
export function assertSameGoalCorrection(
  db: Database,
  projectDirectory: string,
  threadTaskID: string,
  correctionTaskID: string,
): void {
  if (threadTaskID === correctionTaskID)
    throw new Error("A review thread cannot link its task as a correction")
  const original = correctionRoot(db, projectDirectory, threadTaskID)
  const correction = correctionRoot(db, projectDirectory, correctionTaskID)
  if (correction.relation !== "linked" || correction.rootTaskID !== original.rootTaskID)
    throw new Error("Correction task is not a valid same-goal correction")
}

function correctionRoot(db: Database, projectDirectory: string, taskID: string): CorrectionRoot {
  requireTask(db, projectDirectory, taskID)
  requireCorrectionAuthority(db)
  let current = taskID
  const seen = new Set<string>()
  let directRelation: CorrectionRoot["relation"] = "unreviewed"
  for (let depth = 0; depth < 1_000; depth++) {
    if (seen.has(current)) throw new Error("Task correction links contain a cycle")
    seen.add(current)
    const step = correctionStep(db, projectDirectory, taskID, current, directRelation)
    directRelation = step.relation
    if (step.kind === "root") return { rootTaskID: step.rootTaskID, relation: step.relation }
    current = step.taskID
  }
  throw new Error("Task correction chain exceeds the safety limit")
}

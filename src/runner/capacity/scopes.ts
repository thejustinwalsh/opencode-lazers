import type { Database } from "bun:sqlite"
import {
  globalSettingsIn,
  projectSettingsIn,
  rootCapacityOverrideIn,
} from "../../projects/settings.ts"
import { PlanInput } from "../schema.ts"
import { physicalWorkspaceKey } from "../plan-workspace/binding.ts"

export type CapacityScopeLimits = {
  global: number | null
  project: number | null
  root: number | null
}

export function capacityScopeLimits(
  db: Database,
  projectKey: string,
  rootKey: string | null,
): CapacityScopeLimits {
  const settings = globalSettingsIn(db)
  const project = projectSettingsIn(db, projectKey).limit
  if (rootKey === null) return { global: settings.globalSlots, project, root: null }
  const override = rootCapacityOverrideIn(db, projectKey, rootKey)
  return {
    global: settings.globalSlots,
    project,
    root: override.present ? override.value : settings.rootSlots,
  }
}

export function planRootKeyIn(db: Database, planID: string, projectDirectory: string) {
  const body = db
    .query<{ body: string }, [string]>("SELECT body FROM runner_plans WHERE id=?")
    .get(planID)?.body
  try {
    return physicalWorkspaceKey(
      PlanInput.parse(JSON.parse(body ?? "{}")).home?.directory ?? projectDirectory,
    )
  } catch {
    return physicalWorkspaceKey(projectDirectory)
  }
}

/** Scheduler-owned children inherit only from a bound runner/native execution, never the Architect. */
export function nativeParentRootKeyIn(db: Database, sessionID: string): string | null {
  const attempt = db
    .query<{ plan_id: string }, [string]>(
      `SELECT plan_id FROM runner_attempts
       WHERE session_id=? AND state IN ('preparing','running') ORDER BY number DESC LIMIT 1`,
    )
    .get(sessionID)
  if (attempt) {
    const plan = db
      .query<{ project_directory: string }, [string]>(
        "SELECT project_directory FROM runner_plans WHERE id=?",
      )
      .get(attempt.plan_id)
    if (plan) return planRootKeyIn(db, attempt.plan_id, plan.project_directory)
  }
  return (
    db
      .query<{ root_key: string | null }, [string]>(
        `SELECT root_key FROM delegated_agent_admissions
         WHERE kind='native' AND state='admitted' AND session_id=?
         ORDER BY queue_order DESC LIMIT 1`,
      )
      .get(sessionID)?.root_key ?? null
  )
}

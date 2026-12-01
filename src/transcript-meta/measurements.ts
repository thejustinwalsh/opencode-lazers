import type { Database } from "bun:sqlite"
import { transcriptStep } from "./step.ts"
import { MANAGED_USAGE_CATEGORIES, type ManagedUsageCategories } from "../managed-usage/contract.ts"
import { outcomeBinding } from "../runner/inbox.ts"

/** Privacy-safe accounting metadata, written by the existing transcript fold.
 * Non-assistant identity is needed to reject shared/reused input histories.
 */
export type TranscriptMeasurement = {
  id: string
  type: string
  ordinal: number
  route: { providerID: string; modelID: string; variant: string | null } | null
  categories: ManagedUsageCategories | null
  startedAt: number | null
  endedAt: number | null
  retry: boolean
  failed: boolean
  unownedWork: boolean
  reportChildID: string | null
  outcomeBinding?: string | null
  integrationReviewID?: string
}

const object = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {}
const tokens = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
// Other tools may start inference or detached/child work. Do not claim complete
// operation accounting for them without an explicit owning-source extension.
const LOCAL_TOOLS = new Set([
  "read",
  "grep",
  "glob",
  "patch",
  "edit",
  "write",
  "shell",
  "bash",
  "webfetch",
  "websearch",
  "lz-get-task",
  "lz-report-progress",
  "lz-query-tasks",
  "lz-inspect-trajectory",
  "lz-inspect-plan",
  "lz-fallow-report",
  "lz-get-audit",
  "lz-query-audits",
  "lz-read-gambit",
  "lz-report-integration-review",
  "lz-source-search",
  "lz-source-expand",
])

function localCall(name: unknown) {
  if (typeof name !== "string") return false
  return LOCAL_TOOLS.has(name) || (name.startsWith("functions.") && LOCAL_TOOLS.has(name.slice(10)))
}

function unownedTool(part: Record<string, unknown>) {
  if (part.type !== "tool") return false
  if (localCall(part.name)) return false
  if (part.name !== "execute") return true
  // Pinned 2.4.2 CodeModeTool emits state.metadata.toolCalls with the exact
  // qualified tool name/status. Do not inspect program text or retain inputs.
  const calls = object(object(part.state).metadata).toolCalls
  if (!Array.isArray(calls)) return true
  return calls
    .map(object)
    .some((call) => !localCall(call.tool) || !["completed", "error"].includes(String(call.status)))
}

function categoriesOf(raw: Record<string, unknown>): ManagedUsageCategories {
  const usage = object(raw.tokens)
  const cache = object(usage.cache)
  const values = [usage.input, usage.output, usage.reasoning, cache.read, cache.write]
  return Object.fromEntries(
    MANAGED_USAGE_CATEGORIES.map((name, i) => {
      const value = tokens(values[i])
      return [name, { tokens: value, status: value === null ? "missing" : "observed" }]
    }),
  ) as ManagedUsageCategories
}

function syntheticBindings(id: string, type: string, metadata: unknown) {
  if (type !== "synthetic") return { reportChildID: null, outcomeBinding: null }
  const { source, childID } = object(metadata)
  return {
    reportChildID:
      source === "subagent" && typeof childID === "string" && childID.length <= 200
        ? childID
        : null,
    outcomeBinding: outcomeBinding(id, metadata),
  }
}

export function transcriptMeasurement(raw: unknown, ordinal: number): TranscriptMeasurement | null {
  const message = object(raw)
  if (typeof message.id !== "string" || typeof message.type !== "string") return null
  const step = transcriptStep(raw, ordinal)
  const content = Array.isArray(message.content) ? message.content.map(object) : []
  const reviewID = object(message.metadata).lazersIntegrationReviewID
  return {
    id: message.id,
    type: message.type,
    ordinal,
    route:
      step?.providerID && step.modelID
        ? { providerID: step.providerID, modelID: step.modelID, variant: step.variant }
        : null,
    categories: step ? categoriesOf(message) : null,
    startedAt: step?.createdAt ?? null,
    endedAt: step?.completedAt ?? null,
    retry: Boolean(step && message.retry),
    failed: Boolean(step?.errorType),
    unownedWork: content.some(unownedTool),
    ...syntheticBindings(message.id, message.type, message.metadata),
    ...(message.type === "user" && typeof reviewID === "string" && reviewID.length <= 200
      ? { integrationReviewID: reviewID }
      : {}),
  }
}

export function installTranscriptMeasurements(db: Database) {
  db.exec(`CREATE TABLE transcript_measurements (
    project_directory TEXT NOT NULL, session_id TEXT NOT NULL, message_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL, measurement_json TEXT NOT NULL,
    PRIMARY KEY(project_directory,session_id,message_id)
  );
  CREATE INDEX transcript_measurements_order ON transcript_measurements(project_directory,session_id,ordinal);`)
}

export function writeTranscriptMeasurements(
  db: Database,
  project: string,
  sessionID: string,
  base: number,
  page: readonly unknown[],
  final: boolean,
) {
  const ids: string[] = []
  for (const [index, raw] of page.entries()) {
    const measurement = transcriptMeasurement(raw, base + index)
    if (!measurement) continue
    ids.push(measurement.id)
    db.query(
      `INSERT INTO transcript_measurements VALUES(?,?,?,?,?)
      ON CONFLICT(project_directory,session_id,message_id) DO UPDATE SET
      ordinal=excluded.ordinal,measurement_json=excluded.measurement_json
      WHERE measurement_json IS NOT excluded.measurement_json OR ordinal IS NOT excluded.ordinal`,
    ).run(project, sessionID, measurement.id, measurement.ordinal, JSON.stringify(measurement))
  }
  db.query(
    `DELETE FROM transcript_measurements WHERE project_directory=? AND session_id=?
    AND ordinal>=? AND ordinal<? AND message_id NOT IN (SELECT value FROM json_each(?))`,
  ).run(project, sessionID, base, base + page.length, JSON.stringify(ids))
  if (final)
    db.query(
      `DELETE FROM transcript_measurements
    WHERE project_directory=? AND session_id=? AND ordinal>=?`,
    ).run(project, sessionID, base + page.length)
}

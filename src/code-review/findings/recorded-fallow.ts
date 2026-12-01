import { FallowCheckOutput, type FallowFinding } from "../../audit/contract.ts"
import { z } from "zod"
import type { TaskRepository } from "../../storage.ts"
import { FALLOW_CHECK_IDS } from "../../task.ts"
import type { CodeReviewComparisonIdentity } from "../contract.ts"
import { lineOffsets } from "../comparisons/inventory.ts"
import { redactReviewText } from "../discussions/privacy.ts"
import type { FindingProvider } from "./providers.ts"
import type { FindingInventory } from "./inventory.ts"

const check = z.object({
  id: z.string(),
  artifact: z.string(),
  aborted: z.boolean().optional(),
  timedOut: z.boolean(),
  fallow: FallowCheckOutput,
})
const envelope = z.union([
  z.object({ check }).transform((value) => value.check),
  z.object({ result: z.object({ check }) }).transform((value) => value.result.check),
])

function recordedAudit(repository: TaskRepository, pin: CodeReviewComparisonIdentity) {
  const { planID, headRevision, baseRevision } = pin
  if (!planID || !headRevision || !baseRevision || pin.snapshotID) return undefined
  const plan = pin.mode === "plan"
  if (!plan && !pin.attemptID) return undefined
  const effect = repository.read((db) =>
    db
      .query<
        { receipt: string },
        [string, string, string | null, string | null, string, string, string, string]
      >(
        `SELECT e.receipt FROM runner_effects e JOIN runner_plans p ON p.id=e.plan_id
       WHERE p.project_directory=? AND e.plan_id=? AND e.task_id IS ? AND e.attempt_id IS ?
         AND e.kind IN (?,?) AND e.state='completed'
         AND json_extract(e.payload, '$.artifact')=?
         AND COALESCE(json_extract(e.receipt, '$.check.fallow.package.base'),
                      json_extract(e.receipt, '$.result.check.fallow.package.base'))=?
       ORDER BY e.rowid DESC LIMIT 1`,
      )
      .get(
        repository.projectDirectory,
        planID,
        plan ? null : pin.taskID,
        plan ? null : pin.attemptID,
        plan ? "graph-verify:fallow-audit" : "verify:fallow-audit",
        plan ? "graph-verify:lazers-fallow" : "verify:lazers-fallow",
        headRevision,
        baseRevision,
      ),
  )
  if (!effect) return undefined
  const parsed = envelope.safeParse(JSON.parse(effect.receipt))
  if (!parsed.success) return undefined
  const receipt = parsed.data
  const result = receipt.fallow
  if (
    receipt.artifact !== pin.headRevision ||
    !FALLOW_CHECK_IDS.some((id) => id === receipt.id) ||
    receipt.aborted ||
    receipt.timedOut ||
    result.status === "unavailable" ||
    result.package?.base !== pin.baseRevision
  )
    return undefined
  return result.package
}

function locations(inventory: FindingInventory, signal: AbortSignal) {
  const read = inventory.reader()
  const counts = new Map<string, number>()
  let partial = false
  const locate = async (file: string, start?: number, end = start) => {
    signal.throwIfAborted()
    const head = inventory.location("head", file)
    if (!head) {
      const base = inventory.location("base", file)
      if (!base || start) partial = true
      return base
    }
    if (!start || !end) return head
    if (!counts.has(file)) {
      const source = await read("head", file, signal)
      counts.set(file, source.status === "present" ? lineOffsets(source.content).length : 0)
    }
    if (start > end || end > counts.get(file)!) {
      partial = true
      return head
    }
    return { ...head, range: { startLine: start, endLine: end } }
  }
  return { locate, partial: () => partial }
}

async function projectFinding(fact: FallowFinding, locate: ReturnType<typeof locations>["locate"]) {
  const fileLevel = /:(?:removed-tests|assertion-drop)$/.test(fact.rule)
  const location = await locate(fact.file, fileLevel ? undefined : fact.line, fact.endLine)
  if (!location) return undefined
  const related = []
  for (const entry of fact.relatedLocations?.slice(0, 16) ?? []) {
    const pin = await locate(entry.file, entry.line, entry.endLine)
    if (pin) related.push(pin)
  }
  const attributionTaskIDs = [
    ...new Set([...(fact.taskIDs ?? []), ...(fact.taskID ? [fact.taskID] : [])]),
  ].filter((id) => z.uuid().safeParse(id).success)
  const rule =
    /^[a-z][a-z0-9._:-]{0,95}$/.test(fact.rule) && redactReviewText(fact.rule) === fact.rule
      ? fact.rule
      : fact.class
  return {
    rule,
    severity: fact.severity === "warn" ? ("warning" as const) : ("error" as const),
    provenance: "recorded-audit" as const,
    auditAttribution: fact.attribution,
    attributionTaskIDs,
    summary: `Recorded Fallow ${fact.class} finding (${fact.attribution}).`,
    location,
    related,
  }
}

export const recordedFallowProvider: FindingProvider = {
  provider: "fallow",
  // The receipt does not pin a Fallow executable version.
  version: "unrecorded",
  async read(inventory, signal) {
    const audit = recordedAudit(inventory.resolver.repository, inventory.comparison.identity)
    if (!audit) return { state: "unavailable", reason: "no-exact-recording" }
    const pins = locations(inventory, signal)
    const findings = []
    for (const fact of audit.findings.slice(0, 1000)) {
      const row = await projectFinding(fact, pins.locate)
      if (row) findings.push(row)
    }
    const partial = Boolean(
      audit.baseSnapshotSkipped ||
      audit.config.classesNotChecked.length ||
      audit.findings.length > 1000 ||
      pins.partial(),
    )
    return {
      state: partial ? "partial" : "complete",
      reason: partial ? "incomplete-recording" : undefined,
      findings,
    }
  },
}

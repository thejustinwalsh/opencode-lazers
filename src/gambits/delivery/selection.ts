import type { TaskSpec } from "../../task.ts"
import type { PackageInventory } from "../inventory.ts"
import type { GambitCandidate } from "../store.ts"
import { DeliveryPayload } from "./contract.ts"

const normalized = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim()
const STOP = new Set([
  "this",
  "that",
  "with",
  "from",
  "when",
  "then",
  "only",
  "into",
  "have",
  "using",
  "should",
  "must",
])
const words = (text: string) =>
  new Set((text.toLowerCase().match(/[a-z][a-z0-9_]{3,}/g) ?? []).filter((word) => !STOP.has(word)))
const overlap = (a: Set<string>, b: Set<string>) => [...a].filter((word) => b.has(word)).length

/** Lookup normalization only. Original errors stay in the runner's evidence/effects. */
export function failureSignature(text: string) {
  return normalized(text)
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/g, "<id>")
    .replace(/\b(?:msg|ses|call)_[a-z0-9_-]+\b/g, "<id>")
    .replace(/(?:\/[^\s:]+)+(?::\d+(?::\d+)?)?/g, "<path>")
    .replace(/\b\d{10,}\b/g, "<time>")
}

export function targetMatches(target: string, failure: string) {
  const expected = words(failureSignature(target))
  return (
    expected.size >= 2 &&
    overlap(expected, words(failureSignature(failure))) >= Math.min(3, expected.size)
  )
}

export type SelectedGambit = {
  candidate: GambitCandidate
  payload: DeliveryPayload
  score: number
  body: string
}

function applicable(
  candidate: GambitCandidate,
  payload: DeliveryPayload,
  inventory: PackageInventory,
  task: TaskSpec,
) {
  const scope = payload.applicability
  if (
    scope.packageName !== candidate.packageName ||
    scope.packageVersion !== candidate.packageVersion
  )
    return false
  if (
    !payload.provenance.research.sources.every(
      (source) =>
        source.url.startsWith("https://") &&
        [scope.packageVersion, `${scope.packageName}@${scope.packageVersion}`].includes(
          source.appliesTo,
        ),
    )
  )
    return false
  // Match the SAME package-use row: workspace versions and APIs cannot be borrowed from a sibling.
  const use = inventory.packages.find(
    (entry) =>
      entry.name === scope.packageName &&
      entry.version === scope.packageVersion &&
      entry.versionStatus === "resolved" &&
      entry.workspace === scope.workspace &&
      scope.apis.every((api) => entry.apis.includes(api)) &&
      scope.paths.every((path) => entry.locations.some((location) => location.path === path)),
  )
  if (!use) return false
  const paths = [
    ...task.proposal.writeScope,
    ...task.proposal.context.map((item) => item.reference.replace(/:\d+(?::\d+)?$/, "")),
  ]
  const locations = use.locations.filter(
    (location) =>
      (!scope.paths.length || scope.paths.includes(location.path)) &&
      paths.some((path) => path === location.path || new Bun.Glob(path).match(location.path)),
  )
  return (
    locations.length > 0 &&
    scope.apis.every((api) => locations.some((location) => location.apis.includes(api)))
  )
}

function instructionConflict(task: TaskSpec, action: string) {
  const adviceWords = words(action)
  // Conservative abstention, not a semantic instruction judge. Ambiguous authority stays with the worker.
  return [...task.proposal.constraints, ...task.proposal.exclusions].some(
    (instruction) => overlap(words(instruction), adviceWords) >= 2,
  )
}

/** Applicability and authority filter BEFORE lexical ranking. No model call or catalog fallback. */
type SelectionInput = {
  candidates: GambitCandidate[]
  projectKey: string
  inventory: PackageInventory
  task: TaskSpec
  instructions: string
  failure?: string
}

function guidanceAllowed(input: SelectionInput, payload: DeliveryPayload) {
  const { action, pitfall } = payload.guidance
  if (
    !action.trim() ||
    normalized(input.instructions).includes(normalized(action)) ||
    instructionConflict(input.task, action)
  )
    return false
  return !input.failure || targetMatches(pitfall, input.failure)
}

function selectCandidate(
  input: SelectionInput,
  candidate: GambitCandidate,
  query: Set<string>,
): SelectedGambit | undefined {
  if (candidate.projectKey !== input.projectKey || candidate.state === "retired") return
  const parsed = DeliveryPayload.safeParse(candidate.payload)
  if (!parsed.success || !applicable(candidate, parsed.data, input.inventory, input.task)) return
  const payload = parsed.data
  const { situation, pitfall, action } = payload.guidance
  if (!guidanceAllowed(input, payload)) return
  const score = overlap(query, words(`${situation} ${pitfall} ${action}`))
  if (
    !score &&
    !payload.applicability.apis.some((api) => input.task.proposal.objective.includes(api))
  )
    return
  return {
    candidate,
    payload,
    score,
    body: `${candidate.gambitID} r${candidate.revision} (${candidate.packageName}@${candidate.packageVersion}; APIs: ${payload.applicability.apis.join(", ") || "package"}): ${situation}\nPitfall: ${pitfall}\nAction: ${action}\nOriginal/example/sources: lz-read-gambit with candidateID "${candidate.id}" and taskID "${input.task.id}".`,
  }
}

export function selectGambits(input: SelectionInput): SelectedGambit[] {
  const query = words(
    input.failure ?? `${input.task.proposal.objective} ${input.task.proposal.guidance ?? ""}`,
  )
  const selected: SelectedGambit[] = []
  for (const candidate of input.candidates) {
    const entry = selectCandidate(input, candidate, query)
    if (entry) selected.push(entry)
  }
  const seen = new Set<string>()
  return selected
    .sort((a, b) => b.score - a.score || a.candidate.id.localeCompare(b.candidate.id))
    .filter((entry) => {
      const key = normalized(entry.payload.guidance.action)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
}

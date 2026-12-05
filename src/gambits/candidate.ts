import { z } from "zod"
import type { PackageInventory, PackageUse } from "./inventory.ts"

const SelectionSchema = z.strictObject({
  packageName: z.string().min(1),
  packageVersion: z.string().min(1),
  reason: z.string().min(1).max(2000),
})

const SourceSchema = z.strictObject({
  url: z.string().url(),
  title: z.string().min(1).max(1000),
  retrievedAt: z.string().min(1),
  appliesTo: z.string().min(1),
})

const CandidateSchema = z.strictObject({
  gambitID: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,119}$/i),
  packageName: z.string().min(1),
  packageVersion: z.string().min(1),
  apis: z.array(z.string().min(1)).max(100),
  paths: z.array(z.string().min(1)).max(100),
  situation: z.string().min(1).max(4000),
  pitfall: z.string().min(1).max(4000),
  action: z.string().min(1).max(4000),
  example: z.string().max(8000),
  sources: z.array(SourceSchema).max(30),
})

type CandidateInput = z.infer<typeof CandidateSchema>
type SelectionInput = z.infer<typeof SelectionSchema>
const MAX_BUILDER_ITEMS = 200

/** The JSON domain accepted by lz-complete-gambit-builder before inventory checks. */
export const BuilderWork = z.strictObject({
  selections: z.array(SelectionSchema).max(MAX_BUILDER_ITEMS),
  candidates: z.array(CandidateSchema).max(MAX_BUILDER_ITEMS),
})
export const BuilderWorkSchema = BuilderWork
export type BuilderWork = z.infer<typeof BuilderWork>

export type ParsedBuilderResult = {
  validJson: boolean
  selections: SelectionInput[]
  candidates: Array<{ input: CandidateInput; use: PackageUse }>
  invalid: string[]
}

function packageUse(
  inventory: PackageInventory,
  name: string,
  version: string,
): PackageUse | undefined {
  return inventory.packages.find(
    (entry) =>
      entry.name === name && entry.version === version && entry.versionStatus === "resolved",
  )
}

function parseHttpsSource(source: CandidateInput["sources"][number]) {
  try {
    return (
      new URL(source.url).protocol === "https:" && Number.isFinite(Date.parse(source.retrievedAt))
    )
  } catch {
    return false
  }
}

function appliesToPackage(appliesTo: string, name: string, version: string) {
  return appliesTo === `${name}@${version}` || appliesTo === version
}

function parseSelections(raw: unknown, inventory: PackageInventory, invalid: string[]) {
  if (!Array.isArray(raw)) {
    invalid.push("Builder selections field is missing or not an array")
    return []
  }
  if (raw.length > MAX_BUILDER_ITEMS)
    invalid.push(`Builder returned more than ${MAX_BUILDER_ITEMS} package selections`)
  const selections: SelectionInput[] = []
  for (const [index, value] of raw.slice(0, MAX_BUILDER_ITEMS).entries()) {
    const parsed = SelectionSchema.safeParse(value)
    if (!parsed.success) {
      invalid.push(`Selection ${index + 1} is invalid`)
      continue
    }
    if (!packageUse(inventory, parsed.data.packageName, parsed.data.packageVersion)) {
      invalid.push(`Selection ${index + 1} does not identify an observed resolved package`)
      continue
    }
    selections.push(parsed.data)
  }
  return selections
}

function candidateIssue(
  input: CandidateInput,
  inventory: PackageInventory,
  seenIDs: Set<string>,
): { use: PackageUse } | string {
  if (seenIDs.has(input.gambitID)) return "repeats a Gambit id"
  seenIDs.add(input.gambitID)
  const uses = inventory.packages.filter(
    (entry) =>
      entry.name === input.packageName &&
      entry.version === input.packageVersion &&
      entry.versionStatus === "resolved",
  )
  if (!uses.length) return "does not identify an observed resolved package"
  const use = uses.find(
    (entry) =>
      input.apis.every((api) => entry.apis.includes(api)) &&
      input.paths.every((path) => entry.locations.some((location) => location.path === path)),
  )
  if (!use) return "names APIs or paths absent from a matching observed workspace"
  if (!input.sources.length || input.sources.some((source) => !parseHttpsSource(source)))
    return "has no valid HTTPS research source"
  if (
    input.sources.some(
      (source) => !appliesToPackage(source.appliesTo, input.packageName, input.packageVersion),
    )
  )
    return "research applicability does not match its package version"
  return { use }
}

function parseCandidates(raw: unknown, inventory: PackageInventory, invalid: string[]) {
  if (!Array.isArray(raw)) {
    invalid.push("Builder candidates field is missing or not an array")
    return []
  }
  if (raw.length > MAX_BUILDER_ITEMS)
    invalid.push(`Builder returned more than ${MAX_BUILDER_ITEMS} Gambit candidates`)
  const candidates: ParsedBuilderResult["candidates"] = []
  const seenIDs = new Set<string>()
  for (const [index, value] of raw.slice(0, MAX_BUILDER_ITEMS).entries()) {
    const parsed = CandidateSchema.safeParse(value)
    if (!parsed.success) {
      invalid.push(`Candidate ${index + 1} is invalid`)
      continue
    }
    const validation = candidateIssue(parsed.data, inventory, seenIDs)
    if (typeof validation === "string") {
      invalid.push(`Candidate ${index + 1} ${validation}`)
      continue
    }
    candidates.push({ input: parsed.data, use: validation.use })
  }
  return candidates
}

function parsedFailure(message: string): ParsedBuilderResult {
  return { validJson: false, selections: [], candidates: [], invalid: [message] }
}

/** Keep each valid item independently so a malformed sibling cannot erase useful partial work. */
export function parseBuilderResult(text: string, inventory: PackageInventory): ParsedBuilderResult {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return parsedFailure("Builder response is not one complete JSON object")
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return parsedFailure("Builder response root is not an object")
  const record = raw as Record<string, unknown>
  const invalid: string[] = []
  const selections = parseSelections(record.selections, inventory, invalid)
  const candidates = parseCandidates(record.candidates, inventory, invalid)
  return { validJson: true, selections, candidates, invalid }
}

export function candidatePayload(input: {
  candidate: CandidateInput
  use: PackageUse
  inventory: PackageInventory
}) {
  const { candidate, use, inventory } = input
  return {
    schemaVersion: 1,
    applicability: {
      packageName: use.name,
      packageVersion: use.version,
      workspace: use.workspace,
      apis: candidate.apis,
      paths: candidate.paths,
    },
    guidance: {
      situation: candidate.situation,
      pitfall: candidate.pitfall,
      action: candidate.action,
      example: candidate.example,
    },
    provenance: {
      local: {
        inventoryHash: inventory.inventoryHash,
        workspaceDirectory: inventory.workspaceDirectory,
        worktreeIdentity: inventory.worktreeIdentity,
        sourceRevision: inventory.sourceRevision,
        sourceIdentity: inventory.sourceIdentity,
        sourceOrigin: inventory.sourceOrigin,
        sourceDefinition: inventory.sourceDefinition,
        manifestHash: inventory.manifestHash,
        lockHash: inventory.lockHash,
        sourceHash: inventory.sourceHash,
        packageUse: use,
      },
      research: {
        status: "linked",
        sources: candidate.sources,
      },
    },
  }
}

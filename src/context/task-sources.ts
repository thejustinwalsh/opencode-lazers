import type { TaskProposal } from "../task.ts"
import { trackedFiles } from "./repo-map.ts"
import { validSourcePath } from "./source.ts"
import {
  deletedTaskReferences,
  readTaskSource,
  type TaskSourcePermission,
  type TaskSourcePrincipal,
} from "./task-source-origin.ts"

type Range = { start: number; end: number }

function referenceRange(match: RegExpMatchArray): Range[] {
  if (!match[2]) return []
  const start = Number(match[2]),
    end = Number(match[3] ?? match[2])
  return start > 0 && end >= start ? [{ start, end }] : []
}

/** The existing task/advice reference syntax; absence is resolved later, not silently discarded. */
function namedReferences(proposal: TaskProposal, findings: readonly string[]) {
  const references = new Map<string, Range[]>()
  for (const text of [
    ...proposal.context.map((ref) => ref.reference),
    proposal.guidance ?? "",
    ...findings,
  ])
    for (const match of text.matchAll(
      /(?<![a-zA-Z0-9_.@/\\-])((?:[a-zA-Z0-9_.@-]+\/)*[a-zA-Z0-9_.@-]+\.[a-zA-Z][a-zA-Z0-9]*)(?::(\d+)(?:-(\d+))?)?(?![a-zA-Z0-9_@/\\-]|\.[a-zA-Z0-9_.@/\\-])/g,
    )) {
      const path = match[1]!
      if (!validSourcePath(path)) continue
      const ranges = references.get(path) ?? []
      ranges.push(...referenceRange(match))
      references.set(path, ranges)
    }
  return references
}

const matchesPath = (pattern: string, path: string) =>
  new Bun.Glob(pattern).match(path) || path.startsWith(`${pattern.replace(/\/$/, "")}/`)

/** The existing task context's bounded safe-read stage, with explicit origin selection. */
export async function taskSources(input: {
  root: string
  canonical: string
  base: string
  principal: TaskSourcePrincipal
  proposal: TaskProposal
  findings: readonly string[]
  allow: TaskSourcePermission
}) {
  const { root, canonical, base, principal, proposal, findings, allow } = input
  const references = namedReferences(proposal, findings)
  const inventory = new Set(await trackedFiles(root))
  const candidates = references.size
    ? [...references.keys()].sort()
    : [...inventory].filter(
        (path) =>
          validSourcePath(path) && proposal.writeScope.some((scope) => matchesPath(scope, path)),
      )
  const deleted =
    canonical !== root
      ? await deletedTaskReferences(root, [...references.keys()], base, principal.signal)
      : undefined
  const sources: { path: string; workspace: string; content: string }[] = []
  const unavailable: { path: string; workspace: string; reason: string }[] = []
  for (const path of candidates) {
    const source = await readTaskSource({
      path,
      root,
      canonical,
      named: references.has(path),
      deleted,
      inventory,
      principal,
      allow,
    })
    if (source.content !== undefined) sources.push({ ...source, content: source.content })
    else unavailable.push({ path, workspace: source.workspace, reason: source.unavailable! })
  }
  return { references, sources, unavailable }
}

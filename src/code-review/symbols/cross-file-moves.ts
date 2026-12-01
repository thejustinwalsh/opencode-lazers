import type { InternalSymbolFact } from "./worker-protocol.ts"
import { childrenOf, matchOccurrences, takeRenamedPairs } from "./pairing.ts"

export type CrossFileCandidatePair = {
  base: { path: string | null; facts: readonly InternalSymbolFact[] }
  head: { path: string | null; facts: readonly InternalSymbolFact[] }
}

type UnmatchedFacts = { bases: InternalSymbolFact[]; heads: InternalSymbolFact[] }
type MoveCandidate = { fact: InternalSymbolFact; path: string }
type CrossFileMove = {
  base: InternalSymbolFact
  head: InternalSymbolFact
  basePath: string
  headPath: string
}

function unmatchedFacts(
  bases: readonly InternalSymbolFact[],
  heads: readonly InternalSymbolFact[],
): UnmatchedFacts {
  const unmatched: UnmatchedFacts = { bases: [], heads: [] }
  const baseChildren = childrenOf(bases)
  const headChildren = childrenOf(heads)
  const visit = (
    parentBases: readonly InternalSymbolFact[],
    parentHeads: readonly InternalSymbolFact[],
    pairedParent: boolean,
  ) => {
    const matched = matchOccurrences(parentBases, parentHeads, pairedParent)
    const renamed = takeRenamedPairs(matched)
    unmatched.bases.push(...matched.remainingBases)
    unmatched.heads.push(...matched.remainingHeads)
    for (const [base, head] of [...matched.exact, ...renamed])
      visit(baseChildren(base), headChildren(head), true)
  }
  visit(baseChildren(undefined), headChildren(undefined), false)
  return unmatched
}

function moveKey(fact: InternalSymbolFact): string {
  return `${fact.symbol.kind}\0${fact.symbol.name}\0${fact.symbol.contentHash}`
}

function addMoveCandidate(
  candidates: Map<string, MoveCandidate[]>,
  fact: InternalSymbolFact,
  path: string,
): void {
  if (fact.symbol.name === "<redacted-name>") return
  const key = moveKey(fact)
  const matching = candidates.get(key) ?? []
  matching.push({ fact, path })
  candidates.set(key, matching)
}

export function crossFileMoves(files: readonly CrossFileCandidatePair[]): CrossFileMove[] {
  const bases = new Map<string, MoveCandidate[]>()
  const heads = new Map<string, MoveCandidate[]>()
  for (const file of files) {
    const unmatched = unmatchedFacts(file.base.facts, file.head.facts)
    if (file.base.path)
      for (const fact of unmatched.bases) addMoveCandidate(bases, fact, file.base.path)
    if (file.head.path)
      for (const fact of unmatched.heads) addMoveCandidate(heads, fact, file.head.path)
  }

  const pairs: CrossFileMove[] = []
  for (const [key, baseCandidates] of bases) {
    const headCandidates = heads.get(key)
    if (baseCandidates.length !== 1 || headCandidates?.length !== 1) continue
    const base = baseCandidates[0]!
    const head = headCandidates[0]!
    if (base.path === head.path) continue
    pairs.push({
      base: base.fact,
      head: head.fact,
      basePath: base.path,
      headPath: head.path,
    })
  }
  return pairs
}

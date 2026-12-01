import type { InternalSymbolFact } from "./worker-protocol.ts"

export type ExactPairs = {
  exact: [InternalSymbolFact, InternalSymbolFact][]
  remainingBases: InternalSymbolFact[]
  remainingHeads: InternalSymbolFact[]
}

export function childrenOf(facts: readonly InternalSymbolFact[]) {
  const children = new Map<string | null, InternalSymbolFact[]>()
  for (const fact of facts) {
    const parent = fact.symbol.parent
    const list = children.get(parent) ?? []
    list.push(fact)
    children.set(parent, list)
  }
  return (parent: InternalSymbolFact | undefined) => children.get(parent?.symbol.id ?? null) ?? []
}

export function matchOccurrences(
  bases: readonly InternalSymbolFact[],
  heads: readonly InternalSymbolFact[],
  pairedParent: boolean,
): ExactPairs {
  const identity = { exact: [], remainingBases: [...bases], remainingHeads: [...heads] }
  const byContent = pairByKey(identity, pairedParent, (fact) => fact.ownHash)
  const bySignature = pairByKey(byContent, pairedParent, (fact) => fact.signatureHash)
  const byOccurrence = pairByOccurrence(bySignature, pairedParent)
  const order = new Map(heads.map((head, index) => [head, index]))
  byOccurrence.exact.sort(([, left], [, right]) => order.get(left)! - order.get(right)!)
  return byOccurrence
}

function sameDeclaration(
  base: InternalSymbolFact,
  head: InternalSymbolFact,
  pairedParent: boolean,
): boolean {
  if (base.symbol.kind !== head.symbol.kind) return false
  return pairedParent
    ? base.symbol.name === head.symbol.name
    : base.symbol.qualifiedName === head.symbol.qualifiedName
}

function pairByKey(
  matched: ExactPairs,
  pairedParent: boolean,
  keyOf: (fact: InternalSymbolFact) => string | null,
): ExactPairs {
  const result: ExactPairs = {
    exact: [...matched.exact],
    remainingBases: [...matched.remainingBases],
    remainingHeads: [...matched.remainingHeads],
  }
  for (const head of [...result.remainingHeads]) {
    const key = keyOf(head)
    if (key === null) continue
    const index = result.remainingBases.findIndex(
      (base) => sameDeclaration(base, head, pairedParent) && keyOf(base) === key,
    )
    if (index === -1) continue
    result.exact.push([result.remainingBases.splice(index, 1)[0]!, head])
    result.remainingHeads.splice(result.remainingHeads.indexOf(head), 1)
  }
  return result
}

function pairByOccurrence(matched: ExactPairs, pairedParent: boolean): ExactPairs {
  const result: ExactPairs = {
    exact: [...matched.exact],
    remainingBases: [...matched.remainingBases],
    remainingHeads: [...matched.remainingHeads],
  }
  for (const head of [...result.remainingHeads]) {
    const index = result.remainingBases.findIndex(
      (base) => sameDeclaration(base, head, pairedParent) && base.occurrence === head.occurrence,
    )
    if (index === -1) continue
    result.exact.push([result.remainingBases.splice(index, 1)[0]!, head])
    result.remainingHeads.splice(result.remainingHeads.indexOf(head), 1)
  }
  return result
}

function renamedPair(
  base: InternalSymbolFact,
  head: InternalSymbolFact,
  remainingBases: readonly InternalSymbolFact[],
  remainingHeads: readonly InternalSymbolFact[],
): boolean {
  const sameShape = (candidate: InternalSymbolFact) =>
    candidate.symbol.kind === head.symbol.kind &&
    candidate.shapeHash === head.shapeHash &&
    candidate.symbol.name !== head.symbol.name
  const candidates = remainingBases.filter(sameShape)
  if (candidates.length !== 1 || candidates[0] !== base) return false
  return (
    remainingHeads.filter(
      (candidate) =>
        candidate.symbol.kind === base.symbol.kind &&
        candidate.shapeHash === base.shapeHash &&
        candidate.symbol.name !== base.symbol.name,
    ).length === 1
  )
}

export function takeRenamedPairs(matched: ExactPairs): [InternalSymbolFact, InternalSymbolFact][] {
  const pairs: [InternalSymbolFact, InternalSymbolFact][] = []
  for (const head of [...matched.remainingHeads]) {
    const base = matched.remainingBases.find((candidate) =>
      renamedPair(candidate, head, matched.remainingBases, matched.remainingHeads),
    )
    if (!base) continue
    matched.remainingBases.splice(matched.remainingBases.indexOf(base), 1)
    matched.remainingHeads.splice(matched.remainingHeads.indexOf(head), 1)
    pairs.push([base, head])
  }
  return pairs
}

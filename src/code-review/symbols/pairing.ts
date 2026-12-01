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

type RenameShapeGroup = {
  count: number
  nameCounts: Map<string, number>
  factsByName: Map<string, Map<InternalSymbolFact, number>>
}
type RenameShapeIndex = Map<string, RenameShapeGroup>

function renameShapeKey(fact: InternalSymbolFact): string {
  return `${fact.symbol.kind}\0${fact.shapeHash}`
}

function addRenameCandidate(index: RenameShapeIndex, fact: InternalSymbolFact): void {
  const key = renameShapeKey(fact)
  const group = index.get(key) ?? {
    count: 0,
    nameCounts: new Map<string, number>(),
    factsByName: new Map<string, Map<InternalSymbolFact, number>>(),
  }
  const name = fact.symbol.name
  const facts = group.factsByName.get(name) ?? new Map<InternalSymbolFact, number>()
  group.count += 1
  group.nameCounts.set(name, (group.nameCounts.get(name) ?? 0) + 1)
  facts.set(fact, (facts.get(fact) ?? 0) + 1)
  group.factsByName.set(name, facts)
  index.set(key, group)
}

function renameShapeIndex(facts: readonly InternalSymbolFact[]): RenameShapeIndex {
  const index: RenameShapeIndex = new Map()
  for (const fact of facts) addRenameCandidate(index, fact)
  return index
}

function uniqueDifferentNameCandidate(
  index: RenameShapeIndex,
  fact: InternalSymbolFact,
): InternalSymbolFact | undefined {
  const group = index.get(renameShapeKey(fact))
  if (!group || group.count - (group.nameCounts.get(fact.symbol.name) ?? 0) !== 1)
    return undefined
  for (const [name, candidates] of group.factsByName) {
    if (name !== fact.symbol.name) return candidates.keys().next().value
  }
  return undefined
}

function removeRenameCandidate(index: RenameShapeIndex, fact: InternalSymbolFact): void {
  const key = renameShapeKey(fact)
  const group = index.get(key)
  const name = fact.symbol.name
  const candidates = group?.factsByName.get(name)
  const count = candidates?.get(fact)
  if (!group || !candidates || count === undefined) return

  group.count -= 1
  if (count === 1) candidates.delete(fact)
  else candidates.set(fact, count - 1)
  const nameCount = group.nameCounts.get(name)!
  if (nameCount === 1) {
    group.nameCounts.delete(name)
    group.factsByName.delete(name)
  } else group.nameCounts.set(name, nameCount - 1)
  if (group.count === 0) index.delete(key)
}

function consumeRenamePair(
  pair: [InternalSymbolFact, InternalSymbolFact],
  bases: RenameShapeIndex,
  heads: RenameShapeIndex,
  pairedBases: Set<InternalSymbolFact>,
  pairedHeads: Set<InternalSymbolFact>,
): void {
  const [base, head] = pair
  removeRenameCandidate(bases, base)
  removeRenameCandidate(heads, head)
  pairedBases.add(base)
  pairedHeads.add(head)
}

function removePairedFacts(facts: InternalSymbolFact[], paired: Set<InternalSymbolFact>): void {
  const remaining = facts.filter((fact) => !paired.has(fact))
  facts.splice(0, facts.length, ...remaining)
}

export function takeRenamedPairs(matched: ExactPairs): [InternalSymbolFact, InternalSymbolFact][] {
  const bases = renameShapeIndex(matched.remainingBases)
  const heads = renameShapeIndex(matched.remainingHeads)
  const pairs: [InternalSymbolFact, InternalSymbolFact][] = []
  const pairedBases = new Set<InternalSymbolFact>()
  const pairedHeads = new Set<InternalSymbolFact>()
  for (const head of matched.remainingHeads) {
    const base = uniqueDifferentNameCandidate(bases, head)
    if (!base || uniqueDifferentNameCandidate(heads, base) !== head) continue
    const pair: [InternalSymbolFact, InternalSymbolFact] = [base, head]
    consumeRenamePair(pair, bases, heads, pairedBases, pairedHeads)
    pairs.push(pair)
  }
  if (pairs.length > 0) {
    removePairedFacts(matched.remainingBases, pairedBases)
    removePairedFacts(matched.remainingHeads, pairedHeads)
  }
  return pairs
}

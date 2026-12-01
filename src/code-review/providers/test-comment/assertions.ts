import { createHash } from "node:crypto"
import type { LexToken } from "./lexer.ts"
import { delimiterPairs } from "./lexer.ts"

export type SourceSpan = {
  start: number
  end: number
}

export type Assertion = {
  family: "expect" | "assert"
  form: string
  matcher: string
  subject: string
  expected: string
  wildcard: boolean
  signature: string
  span: SourceSpan
}

export type TestBlock = {
  key: string
  testID: string
  kind: "test" | "it" | "specify"
  skipped: boolean
  span: SourceSpan
  assertions: Assertion[]
  assertionsComplete: boolean
}

export type PairedTestChange =
  | { rule: "test-skipped"; base: TestBlock; head: TestBlock }
  | {
      rule: "strict-assertion-loosened" | "expected-value-widened"
      base: TestBlock
      head: TestBlock
      baseAssertion: Assertion
      headAssertion: Assertion
    }
  | {
      rule: "assertion-removed"
      base: TestBlock
      head: TestBlock
      assertion: Assertion
    }

export type TestComparison = {
  changes: PairedTestChange[]
  ambiguousKeys: string[]
  exceededLimit: boolean
  unsupportedSyntax: boolean
}

type CallDescriptor = {
  root: string
  modifiers: string[]
  open: number
  close: number
  args: Array<{ start: number; end: number }>
}

type TestCandidate = {
  call: CallDescriptor
  title: string
  kind: TestBlock["kind"]
  skipped: boolean
  body: SourceSpan | null
}

type SuiteCandidate = {
  call: CallDescriptor
  title: string
  skipped: boolean
  body: SourceSpan | null
}

const TEST_NAMES = new Map<string, TestBlock["kind"]>([
  ["test", "test"],
  ["it", "it"],
  ["specify", "specify"],
  ["xtest", "test"],
  ["xit", "it"],
  ["xspecify", "specify"],
])

const SUITE_NAMES = new Set(["describe", "context", "suite", "xdescribe", "xsuite"])
const EXPECT_MATCHERS = new Set([
  "toBe",
  "toEqual",
  "toStrictEqual",
  "toBeInstanceOf",
  "toBeTruthy",
  "toBeFalsy",
  "toBeDefined",
  "toBeNull",
  "toBeUndefined",
  "toContain",
  "toContainEqual",
  "toMatch",
  "toMatchObject",
  "toHaveLength",
  "toHaveProperty",
  "toHaveBeenCalled",
  "toHaveBeenCalledTimes",
  "toHaveBeenCalledWith",
  "toHaveBeenLastCalledWith",
  "toHaveBeenNthCalledWith",
  "toHaveReturned",
  "toHaveReturnedTimes",
  "toHaveReturnedWith",
  "toThrow",
  "toThrowError",
  "toBeGreaterThan",
  "toBeGreaterThanOrEqual",
  "toBeLessThan",
  "toBeLessThanOrEqual",
  "toMatchSnapshot",
  "toMatchInlineSnapshot",
])
const STRICT_EXPECT_MATCHERS = new Set(["toBe", "toEqual", "toStrictEqual"])
const STRICT_ASSERT_MATCHERS = new Set(["strictEqual", "deepStrictEqual"])
const LOOSE_ASSERT_MATCHERS = new Set(["ok", "assert"])
const ASSERT_MATCHERS = new Set([
  ...STRICT_ASSERT_MATCHERS,
  ...LOOSE_ASSERT_MATCHERS,
  "ok",
  "notEqual",
  "notStrictEqual",
  "notDeepEqual",
  "notDeepStrictEqual",
  "ifError",
  "rejects",
  "doesNotReject",
  "throws",
  "doesNotThrow",
])
const MAX_ASSERTIONS_PER_TEST = 500

type AssertionAnalysis = {
  assertions: Assertion[]
  unsupportedSyntax: boolean
}

function codeTokens(tokens: readonly LexToken[]): LexToken[] {
  return tokens.filter((token) => token.kind !== "comment")
}

function splitArguments(
  tokens: readonly LexToken[],
  open: number,
  close: number,
  pairs: ReadonlyMap<number, number>,
): Array<{ start: number; end: number }> {
  const result: Array<{ start: number; end: number }> = []
  let start = open + 1
  for (let index = open + 1; index < close; index++) {
    const token = tokens[index]!
    const pair = pairs.get(index)
    if (pair !== undefined && pair > index) {
      index = pair
      continue
    }
    if (token.value === ",") {
      if (start < index) result.push({ start, end: index })
      start = index + 1
    }
  }
  if (start < close) result.push({ start, end: close })
  return result
}

function callAt(
  tokens: readonly LexToken[],
  index: number,
  pairs: ReadonlyMap<number, number>,
): CallDescriptor | undefined {
  const first = tokens[index]
  if (first?.kind !== "identifier") return undefined
  if (isMemberAccess(tokens, index)) return undefined
  const target = callTarget(tokens, index + 1)
  if (!target) return undefined
  const close = pairs.get(target.open)
  if (close === undefined) return undefined
  return {
    root: first.value,
    modifiers: target.modifiers,
    open: target.open,
    close,
    args: splitArguments(tokens, target.open, close, pairs),
  }
}

function isMemberAccess(tokens: readonly LexToken[], index: number): boolean {
  const previous = tokens[index - 1]?.value
  return index > 0 && (previous === "." || previous === "?.")
}

function callTarget(
  tokens: readonly LexToken[],
  start: number,
): { modifiers: string[]; open: number } | undefined {
  const modifiers: string[] = []
  let cursor = start
  while (tokens[cursor]?.value === "." && tokens[cursor + 1]?.kind === "identifier") {
    modifiers.push(tokens[cursor + 1]!.value)
    cursor += 2
  }
  if (tokens[cursor]?.value !== "(") return undefined
  return { modifiers, open: cursor }
}

function rawArgument(
  tokens: readonly LexToken[],
  source: string,
  arg: { start: number; end: number },
): string {
  const first = tokens[arg.start]
  const last = tokens[arg.end - 1]
  return first && last ? source.slice(first.start, last.end) : ""
}

function staticTitle(
  tokens: readonly LexToken[],
  source: string,
  argument: { start: number; end: number } | undefined,
): string {
  if (!argument) return ""
  const first = tokens[argument.start]
  if (!first || argument.end !== argument.start + 1)
    return rawArgument(tokens, source, argument).replace(/\s+/g, " ")
  if (first.kind === "string") return first.value.slice(1, -1).replace(/\\([\\'"nrt])/g, "$1")
  if (first.kind === "template" && !first.value.includes("${"))
    return first.value.slice(1, -1).replace(/\\([\\`$])/g, "$1")
  return first.value
}

function hasStaticTitle(
  tokens: readonly LexToken[],
  argument: { start: number; end: number } | undefined,
): boolean {
  if (!argument || argument.end !== argument.start + 1) return false
  const title = tokens[argument.start]!
  return title.kind === "string" || (title.kind === "template" && !title.value.includes("${"))
}

function callbackSpan(
  tokens: readonly LexToken[],
  argument: { start: number; end: number } | undefined,
  pairs: ReadonlyMap<number, number>,
): SourceSpan | null {
  if (!argument) return null
  for (let index = argument.start; index < argument.end; index++) {
    if (tokens[index]!.value === "=>") return arrowBodySpan(tokens, argument, index, pairs)
    if (tokens[index]!.value === "function") return functionBodySpan(tokens, argument, index, pairs)
  }
  return null
}

function arrowBodySpan(
  tokens: readonly LexToken[],
  argument: { start: number; end: number },
  arrow: number,
  pairs: ReadonlyMap<number, number>,
): SourceSpan | null {
  const body = arrow + 1
  if (tokens[body]?.value === "{") {
    const close = pairs.get(body)
    return close === undefined ? null : { start: tokens[body]!.end, end: tokens[close]!.start }
  }
  const first = tokens[body]
  const last = tokens[argument.end - 1]
  return first && last ? { start: first.start, end: last.end } : null
}

function functionBodySpan(
  tokens: readonly LexToken[],
  argument: { start: number; end: number },
  functionIndex: number,
  pairs: ReadonlyMap<number, number>,
): SourceSpan | null {
  let body = functionIndex + 1
  while (body < argument.end && tokens[body]!.value !== "{") body++
  const close = pairs.get(body)
  return body < argument.end && close !== undefined
    ? { start: tokens[body]!.end, end: tokens[close]!.start }
    : null
}

function propertyChain(
  tokens: readonly LexToken[],
  start: number,
): { names: string[]; open: number } | undefined {
  const names: string[] = []
  let cursor = start
  while (tokens[cursor]?.value === "." && tokens[cursor + 1]?.kind === "identifier") {
    names.push(tokens[cursor + 1]!.value)
    cursor += 2
  }
  return tokens[cursor]?.value === "(" ? { names, open: cursor } : undefined
}

function canonical(tokens: readonly LexToken[], start: number, end: number): string {
  return tokens
    .slice(start, end)
    .map((token) => `${token.kind}:${token.value}`)
    .join("|")
}

function wildcardIn(tokens: readonly LexToken[], start: number, end: number): boolean {
  for (let index = start; index + 3 < end; index++) {
    if (
      tokens[index]!.value === "expect" &&
      tokens[index + 1]!.value === "." &&
      [
        "any",
        "anything",
        "arrayContaining",
        "objectContaining",
        "stringContaining",
        "stringMatching",
        "closeTo",
      ].includes(tokens[index + 2]!.value) &&
      tokens[index + 3]!.value === "("
    )
      return true
  }
  return false
}

function staticTruthiness(value: string): boolean | undefined {
  if (value === "identifier:true") return true
  if (value === "identifier:false" || value === "identifier:null") return false
  if (value === "identifier:undefined") return undefined
  return numericTruthiness(value) ?? stringTruthiness(value) ?? nonPrimitiveTruthiness(value)
}

function numericTruthiness(value: string): boolean | undefined {
  const numeric = value.match(/^(?:number:)?(-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?n?)$/i)
  if (!numeric) return undefined
  const literal = numeric[1]!
  if (literal.endsWith("n")) return literal !== "0n" && literal !== "-0n"
  return Number(literal) !== 0
}

function stringTruthiness(value: string): boolean | undefined {
  if (!/^string:(["']).*\1$/.test(value)) return undefined
  const literal = value.slice("string:".length)
  return literal.slice(1, -1).length > 0
}

function nonPrimitiveTruthiness(value: string): boolean | undefined {
  return value.startsWith("punctuation:{") ||
    value.startsWith("punctuation:[") ||
    value.startsWith("identifier:function") ||
    value.startsWith("identifier:class")
    ? true
    : undefined
}

function isUndefinedLiteral(value: string): boolean {
  return (
    value === "identifier:undefined" ||
    value === "identifier:void|number:0" ||
    value === "identifier:void|number:0n"
  )
}

function assertionForExpect(
  tokens: readonly LexToken[],
  pairs: ReadonlyMap<number, number>,
  index: number,
): Assertion | undefined {
  const expectCall = callAt(tokens, index, pairs)
  if (!expectCall || expectCall.root !== "expect" || expectCall.modifiers.length > 0)
    return undefined
  const subjectArg = expectCall.args[0]
  if (!subjectArg) return undefined
  const matched = expectMatcher(tokens, expectCall.close + 1, pairs)
  if (!matched) return undefined
  const subject = canonical(tokens, subjectArg.start, subjectArg.end)
  const form = `${matched.negated ? "not." : ""}${matched.matcher}`
  return {
    family: "expect",
    form,
    matcher: matched.matcher,
    subject,
    expected: matched.expected,
    wildcard: matched.wildcard,
    signature: canonical(tokens, index, matched.close + 1),
    span: { start: tokens[index]!.start, end: tokens[matched.close]!.end },
  }
}

function expectMatcher(
  tokens: readonly LexToken[],
  start: number,
  pairs: ReadonlyMap<number, number>,
):
  | { matcher: string; close: number; negated: boolean; expected: string; wildcard: boolean }
  | undefined {
  const chain = propertyChain(tokens, start)
  const matcher = chain?.names.at(-1)
  if (!chain || !matcher || !EXPECT_MATCHERS.has(matcher)) return undefined
  const close = pairs.get(chain.open)
  if (close === undefined) return undefined
  const expectedArg = splitArguments(tokens, chain.open, close, pairs)[0]
  return {
    matcher,
    close,
    negated: chain.names.includes("not"),
    expected: expectedArg ? canonical(tokens, expectedArg.start, expectedArg.end) : "",
    wildcard: expectedArg ? wildcardIn(tokens, expectedArg.start, expectedArg.end) : false,
  }
}

function assertionForAssert(
  tokens: readonly LexToken[],
  pairs: ReadonlyMap<number, number>,
  index: number,
): Assertion | undefined {
  const call = callAt(tokens, index, pairs)
  if (!call || call.root !== "assert" || call.modifiers.length > 1) return undefined
  const matcher = call.modifiers[0] ?? "assert"
  if (!supportedAssertMatcher(matcher)) return undefined
  const subjectArg = call.args[0]
  if (!subjectArg) return undefined
  return assertAssertion(tokens, index, call, matcher, subjectArg, call.args[1])
}

function assertAssertion(
  tokens: readonly LexToken[],
  index: number,
  call: CallDescriptor,
  matcher: string,
  subjectArg: { start: number; end: number },
  expectedArg: { start: number; end: number } | undefined,
): Assertion {
  return {
    family: "assert",
    form: matcher === "assert" ? "assert" : `assert.${matcher}`,
    matcher,
    subject: canonical(tokens, subjectArg.start, subjectArg.end),
    expected: expectedArg ? canonical(tokens, expectedArg.start, expectedArg.end) : "",
    wildcard: false,
    signature: canonical(tokens, index, call.close + 1),
    span: { start: tokens[index]!.start, end: tokens[call.close]!.end },
  }
}

function supportedAssertMatcher(matcher: string): boolean {
  return matcher === "assert" || ASSERT_MATCHERS.has(matcher)
}

function assertionAt(
  tokens: readonly LexToken[],
  pairs: ReadonlyMap<number, number>,
  index: number,
): { assertion?: Assertion; unsupported: boolean } | undefined {
  const token = tokens[index]!
  if (token.value === "expect") {
    const call = callAt(tokens, index, pairs)
    if (!call || call.modifiers.length > 0) return { unsupported: false }
    const assertion = assertionForExpect(tokens, pairs, index)
    return { assertion, unsupported: !assertion }
  }
  if (token.value === "assert" && callAt(tokens, index, pairs)) {
    const assertion = assertionForAssert(tokens, pairs, index)
    return { assertion, unsupported: !assertion }
  }
  return undefined
}

function assertionsIn(tokens: readonly LexToken[], body: SourceSpan | null): AssertionAnalysis {
  if (!body) return { assertions: [], unsupportedSyntax: true }
  const within = codeTokens(tokens).filter(
    (token) => token.start >= body.start && token.end <= body.end,
  )
  const pairs = delimiterPairs(within)
  const assertions: Assertion[] = []
  let unsupportedSyntax = false
  for (let index = 0; index < within.length; index++) {
    if (within[index]!.kind !== "identifier") continue
    const result = assertionAt(within, pairs, index)
    if (!result) continue
    if (result.assertion) assertions.push(result.assertion)
    unsupportedSyntax ||= result.unsupported
  }
  return { assertions, unsupportedSyntax }
}

type CandidateResult = {
  test?: TestCandidate
  suite?: SuiteCandidate
  unsupportedSyntax: boolean
}

type CandidateType = { kind: TestBlock["kind"]; suite: false } | { kind: null; suite: true }

function candidateType(call: CallDescriptor): CandidateType | undefined {
  const kind = TEST_NAMES.get(call.root)
  if (kind) return { kind, suite: false }
  return SUITE_NAMES.has(call.root) ? { kind: null, suite: true } : undefined
}

function skippedCall(call: CallDescriptor): boolean {
  return (
    call.root.startsWith("x") || call.modifiers.includes("skip") || call.modifiers.includes("todo")
  )
}

function testCandidate(
  call: CallDescriptor,
  kind: TestBlock["kind"],
  title: string,
  titleIsStatic: boolean,
  skipped: boolean,
  body: SourceSpan | null,
): CandidateResult {
  if (!titleIsStatic || !body) return { unsupportedSyntax: true }
  return { test: { call, title, kind, skipped, body }, unsupportedSyntax: false }
}

function suiteCandidate(
  call: CallDescriptor,
  title: string,
  titleIsStatic: boolean,
  skipped: boolean,
  body: SourceSpan | null,
): CandidateResult {
  return {
    suite: { call, title, skipped, body },
    unsupportedSyntax: !titleIsStatic || !body,
  }
}

function unsupportedCandidateModifiers(call: CallDescriptor): boolean {
  return call.modifiers.some((modifier) => modifier === "each" || modifier === "for")
}

function callbackArgument(
  code: readonly LexToken[],
  args: CallDescriptor["args"],
): { start: number; end: number } | undefined {
  return args.find((argument) =>
    code
      .slice(argument.start, argument.end)
      .some((token) => token.value === "=>" || token.value === "function"),
  )
}

function candidateAt(
  call: CallDescriptor,
  code: readonly LexToken[],
  source: string,
  pairs: ReadonlyMap<number, number>,
): CandidateResult | undefined {
  const type = candidateType(call)
  if (!type) return undefined
  if (unsupportedCandidateModifiers(call)) return { unsupportedSyntax: true }

  const titleIsStatic = hasStaticTitle(code, call.args[0])
  const body = callbackSpan(code, callbackArgument(code, call.args), pairs)
  const title = staticTitle(code, source, call.args[0])
  const skipped = skippedCall(call)
  return type.suite
    ? suiteCandidate(call, title, titleIsStatic, skipped, body)
    : testCandidate(call, type.kind, title, titleIsStatic, skipped, body)
}

function testCandidates(
  tokens: readonly LexToken[],
  source: string,
): {
  tests: TestCandidate[]
  suites: SuiteCandidate[]
  unsupportedSyntax: boolean
} {
  const code = codeTokens(tokens)
  const pairs = delimiterPairs(code)
  const tests: TestCandidate[] = []
  const suites: SuiteCandidate[] = []
  let unsupportedSyntax = false
  for (let index = 0; index < code.length; index++) {
    const call = callAt(code, index, pairs)
    if (!call) continue
    const candidate = candidateAt(call, code, source, pairs)
    if (!candidate) continue
    unsupportedSyntax ||= candidate.unsupportedSyntax
    if (candidate.test) tests.push(candidate.test)
    if (candidate.suite) suites.push(candidate.suite)
  }
  return { tests, suites, unsupportedSyntax }
}

function spanOfCall(tokens: readonly LexToken[], call: CallDescriptor): SourceSpan {
  return {
    start: tokens[call.open - call.modifiers.length * 2 - 1]!.start,
    end: tokens[call.close]!.end,
  }
}

function extractTests(
  tokens: readonly LexToken[],
  source: string,
): {
  tests: TestBlock[]
  unsupportedSyntax: boolean
} {
  const { tests, suites, unsupportedSyntax: candidatesUnsupported } = testCandidates(tokens, source)
  const code = codeTokens(tokens)
  let unsupportedSyntax = candidatesUnsupported
  const blocks = tests.map((candidate) => {
    const enclosing = suites
      .filter(
        (suite) =>
          suite.body !== null &&
          candidate.call.open > 0 &&
          code[candidate.call.open]!.start >= suite.body.start &&
          code[candidate.call.close]!.end <= suite.body.end,
      )
      .sort((left, right) => {
        const leftSpan = left.body!.end - left.body!.start
        const rightSpan = right.body!.end - right.body!.start
        return rightSpan - leftSpan
      })
    const suiteNames = enclosing.map((suite) => suite.title)
    const skipped = candidate.skipped || enclosing.some((suite) => suite.skipped)
    const callSpan = spanOfCall(code, candidate.call)
    const analysis = assertionsIn(tokens, candidate.body)
    if (analysis.unsupportedSyntax) unsupportedSyntax = true
    return {
      key: `${suiteNames.join("\u001f")}\n${candidate.kind}\n${candidate.title}`,
      testID: createHash("sha256")
        .update(`${suiteNames.join("\u001f")}\n${candidate.kind}\n${candidate.title}`)
        .digest("hex"),
      kind: candidate.kind,
      skipped,
      span: callSpan,
      assertions: analysis.assertions,
      assertionsComplete: !analysis.unsupportedSyntax,
    } satisfies TestBlock
  })
  return { tests: blocks, unsupportedSyntax }
}

function commonRun(left: readonly string[], right: readonly string[]): Array<[number, number]> {
  const rows = Array.from({ length: left.length + 1 }, () =>
    new Array<number>(right.length + 1).fill(0),
  )
  for (let i = left.length - 1; i >= 0; i--) {
    for (let j = right.length - 1; j >= 0; j--) {
      rows[i]![j] =
        left[i] === right[j]
          ? rows[i + 1]![j + 1]! + 1
          : Math.max(rows[i + 1]![j]!, rows[i]![j + 1]!)
    }
  }
  const result: Array<[number, number]> = []
  for (let i = 0, j = 0; i < left.length && j < right.length;) {
    if (left[i] === right[j]) result.push([i++, j++])
    else if (rows[i + 1]![j]! >= rows[i]![j + 1]!) i++
    else j++
  }
  return result
}

function alignAssertions(base: readonly Assertion[], head: readonly Assertion[]) {
  const exact = commonRun(
    base.map((assertion) => assertion.signature),
    head.map((assertion) => assertion.signature),
  )
  const pairedBase = new Set(exact.map(([index]) => index))
  const pairedHead = new Set(exact.map(([, index]) => index))
  const changed: Array<[Assertion, Assertion]> = []
  const removed: Assertion[] = []
  for (let baseIndex = 0; baseIndex < base.length; baseIndex++) {
    if (pairedBase.has(baseIndex)) continue
    const before = base[baseIndex]!
    const headIndex = head.findIndex(
      (after, index) =>
        !pairedHead.has(index) &&
        before.family === after.family &&
        before.subject === after.subject,
    )
    if (headIndex >= 0) {
      pairedBase.add(baseIndex)
      pairedHead.add(headIndex)
      changed.push([before, head[headIndex]!])
    } else {
      removed.push(before)
    }
  }
  return { changed, removed }
}

function weakenedMatcher(base: Assertion, head: Assertion): boolean {
  if (base.family !== head.family || !strictAssertion(base)) return false
  if (base.family === "expect" && base.form.startsWith("not.")) return false
  return weakenedByMatcher(base, head)
}

function strictAssertion(assertion: Assertion): boolean {
  return assertion.family === "expect"
    ? STRICT_EXPECT_MATCHERS.has(assertion.matcher)
    : STRICT_ASSERT_MATCHERS.has(assertion.matcher)
}

function weakenedByMatcher(base: Assertion, head: Assertion): boolean {
  if (isTruthinessMatcher(head.matcher)) return staticTruthiness(base.expected) === true
  if (head.matcher === "toBeFalsy") return staticTruthiness(base.expected) === false
  return isDefinedMatcher(head.matcher) && hasDefinedExpectedValue(base.expected)
}

function isTruthinessMatcher(matcher: string): boolean {
  return matcher === "toBeTruthy" || matcher === "ok" || matcher === "assert"
}

function isDefinedMatcher(matcher: string): boolean {
  return matcher === "toBeDefined"
}

function hasDefinedExpectedValue(expected: string): boolean {
  return expected !== "" && !isUndefinedLiteral(expected)
}

function groupTests(tests: readonly TestBlock[]): Map<string, TestBlock[]> {
  const groups = new Map<string, TestBlock[]>()
  for (const block of tests) {
    const current = groups.get(block.key) ?? []
    current.push(block)
    groups.set(block.key, current)
  }
  return groups
}

function uniquePairedTests(
  baseByKey: ReadonlyMap<string, TestBlock[]>,
  headByKey: ReadonlyMap<string, TestBlock[]>,
): { pairs: Array<[TestBlock, TestBlock]>; ambiguousKeys: string[] } {
  const pairs: Array<[TestBlock, TestBlock]> = []
  const ambiguousKeys: string[] = []
  for (const [key, baseBlocks] of baseByKey) {
    const headBlocks = headByKey.get(key)
    if (!headBlocks) continue
    if (baseBlocks.length !== 1 || headBlocks.length !== 1) {
      ambiguousKeys.push(key)
      continue
    }
    pairs.push([baseBlocks[0]!, headBlocks[0]!])
  }
  return { pairs, ambiguousKeys }
}

function comparePair(
  base: TestBlock,
  head: TestBlock,
): {
  changes: PairedTestChange[]
  exceededLimit: boolean
} {
  const changes: PairedTestChange[] = []
  if (head.skipped && !base.skipped) changes.push({ rule: "test-skipped", base, head })
  if (!base.assertionsComplete || !head.assertionsComplete) return { changes, exceededLimit: false }
  if (
    base.assertions.length > MAX_ASSERTIONS_PER_TEST ||
    head.assertions.length > MAX_ASSERTIONS_PER_TEST
  )
    return { changes, exceededLimit: true }

  const aligned = alignAssertions(base.assertions, head.assertions)
  changes.push(...compareChangedAssertions(base, head, aligned.changed))
  if (head.assertions.length < base.assertions.length)
    changes.push(
      ...aligned.removed.map((assertion): PairedTestChange => ({
        rule: "assertion-removed",
        base,
        head,
        assertion,
      })),
    )
  return { changes, exceededLimit: false }
}

function compareChangedAssertions(
  base: TestBlock,
  head: TestBlock,
  assertions: Array<[Assertion, Assertion]>,
): PairedTestChange[] {
  const changes: PairedTestChange[] = []
  for (const [baseAssertion, headAssertion] of assertions) {
    if (weakenedMatcher(baseAssertion, headAssertion)) {
      changes.push({
        rule: "strict-assertion-loosened",
        base,
        head,
        baseAssertion,
        headAssertion,
      })
    } else if (isWidenedExpectedValue(baseAssertion, headAssertion)) {
      changes.push({
        rule: "expected-value-widened",
        base,
        head,
        baseAssertion,
        headAssertion,
      })
    }
  }
  return changes
}

function isWidenedExpectedValue(base: Assertion, head: Assertion): boolean {
  return (
    base.family === "expect" &&
    head.family === "expect" &&
    base.form === head.form &&
    base.expected !== "" &&
    head.wildcard
  )
}

export function compareTests(
  baseTokens: readonly LexToken[],
  baseSource: string,
  headTokens: readonly LexToken[],
  headSource: string,
): TestComparison {
  const before = extractTests(baseTokens, baseSource)
  const after = extractTests(headTokens, headSource)
  const pairs = uniquePairedTests(groupTests(before.tests), groupTests(after.tests))
  const changes: PairedTestChange[] = []
  let exceededLimit = false
  for (const [base, head] of pairs.pairs) {
    const compared = comparePair(base, head)
    changes.push(...compared.changes)
    exceededLimit ||= compared.exceededLimit
  }
  return {
    changes,
    ambiguousKeys: [...new Set(pairs.ambiguousKeys)].sort(),
    exceededLimit,
    unsupportedSyntax: before.unsupportedSyntax || after.unsupportedSyntax,
  }
}

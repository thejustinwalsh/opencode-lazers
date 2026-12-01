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
  if (index > 0 && (tokens[index - 1]!.value === "." || tokens[index - 1]!.value === "?.")) {
    return undefined
  }
  const modifiers: string[] = []
  let cursor = index + 1
  while (tokens[cursor]?.value === "." && tokens[cursor + 1]?.kind === "identifier") {
    modifiers.push(tokens[cursor + 1]!.value)
    cursor += 2
  }
  if (tokens[cursor]?.value !== "(") return undefined
  const close = pairs.get(cursor)
  if (close === undefined) return undefined
  return {
    root: first.value,
    modifiers,
    open: cursor,
    close,
    args: splitArguments(tokens, cursor, close, pairs),
  }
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
    if (tokens[index]!.value === "=>") {
      const body = index + 1
      if (tokens[body]?.value === "{") {
        const close = pairs.get(body)
        if (close !== undefined) return { start: tokens[body]!.end, end: tokens[close]!.start }
      }
      const first = tokens[body]
      const last = tokens[argument.end - 1]
      return first && last ? { start: first.start, end: last.end } : null
    }
    if (tokens[index]!.value === "function") {
      let body = index + 1
      while (body < argument.end && tokens[body]!.value !== "{") body++
      const close = pairs.get(body)
      if (body < argument.end && close !== undefined)
        return { start: tokens[body]!.end, end: tokens[close]!.start }
    }
  }
  return null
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
  const numeric = value.match(/^(?:number:)?(-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?n?)$/i)
  if (numeric) {
    const literal = numeric[1]!
    if (literal.endsWith("n")) return literal !== "0n" && literal !== "-0n"
    return Number(literal) !== 0
  }
  if (/^string:(["']).*\1$/.test(value)) {
    const literal = value.slice("string:".length)
    return literal.slice(1, -1).length > 0
  }
  if (
    value.startsWith("punctuation:{") ||
    value.startsWith("punctuation:[") ||
    value.startsWith("identifier:function") ||
    value.startsWith("identifier:class")
  )
    return true
  return undefined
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
  const chain = propertyChain(tokens, expectCall.close + 1)
  if (!chain || chain.names.length === 0) return undefined
  const matcher = chain.names.at(-1)!
  if (!EXPECT_MATCHERS.has(matcher)) return undefined
  const matcherClose = pairs.get(chain.open)
  if (matcherClose === undefined) return undefined
  const expectedArg = splitArguments(tokens, chain.open, matcherClose, pairs)[0]
  const subject = canonical(tokens, subjectArg.start, subjectArg.end)
  const form = `${chain.names.includes("not") ? "not." : ""}${matcher}`
  return {
    family: "expect",
    form,
    matcher,
    subject,
    expected: expectedArg ? canonical(tokens, expectedArg.start, expectedArg.end) : "",
    wildcard: expectedArg ? wildcardIn(tokens, expectedArg.start, expectedArg.end) : false,
    signature: canonical(tokens, index, matcherClose + 1),
    span: { start: tokens[index]!.start, end: tokens[matcherClose]!.end },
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
  if (matcher !== "assert" && !ASSERT_MATCHERS.has(matcher)) return undefined
  const subjectArg = call.args[0]
  if (!subjectArg) return undefined
  const expectedArg = call.args[1]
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

function assertionsIn(tokens: readonly LexToken[], body: SourceSpan | null): AssertionAnalysis {
  if (!body) return { assertions: [], unsupportedSyntax: true }
  const within = codeTokens(tokens).filter(
    (token) => token.start >= body.start && token.end <= body.end,
  )
  const pairs = delimiterPairs(within)
  const assertions: Assertion[] = []
  let unsupportedSyntax = false
  for (let index = 0; index < within.length; index++) {
    const token = within[index]!
    if (token.kind !== "identifier") continue
    if (token.value === "expect") {
      const call = callAt(within, index, pairs)
      if (!call || call.modifiers.length > 0) continue
      const assertion = assertionForExpect(within, pairs, index)
      if (assertion) assertions.push(assertion)
      else unsupportedSyntax = true
      continue
    }
    if (token.value === "assert") {
      const call = callAt(within, index, pairs)
      if (!call) continue
      const assertion = assertionForAssert(within, pairs, index)
      if (assertion) assertions.push(assertion)
      else unsupportedSyntax = true
    }
  }
  return { assertions, unsupportedSyntax }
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
    const testKind = TEST_NAMES.get(call.root)
    const suite = SUITE_NAMES.has(call.root)
    if (!testKind && !suite) continue
    if (call.modifiers.some((modifier) => modifier === "each" || modifier === "for")) {
      unsupportedSyntax = true
      continue
    }
    const titleIsStatic = hasStaticTitle(code, call.args[0])
    if (!titleIsStatic) unsupportedSyntax = true
    const callback = call.args.find((argument) =>
      code
        .slice(argument.start, argument.end)
        .some((token) => token.value === "=>" || token.value === "function"),
    )
    const body = callbackSpan(code, callback, pairs)
    const title = staticTitle(code, source, call.args[0])
    const skipped =
      call.root.startsWith("x") ||
      call.modifiers.includes("skip") ||
      call.modifiers.includes("todo")
    if (testKind) {
      if (!titleIsStatic || !body) {
        if (!body) unsupportedSyntax = true
        continue
      }
      tests.push({
        call,
        title,
        kind: testKind,
        skipped,
        body,
      })
    } else {
      suites.push({ call, title, skipped, body })
      if (!body) unsupportedSyntax = true
    }
  }
  return { tests, suites, unsupportedSyntax }
}

function spanOfCall(tokens: readonly LexToken[], call: CallDescriptor): SourceSpan {
  return {
    start: tokens[call.open - call.modifiers.length * 2 - 1]!.start,
    end: tokens[call.close]!.end,
  }
}

export function extractTests(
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
  if (base.family !== head.family) return false
  if (!STRICT_EXPECT_MATCHERS.has(base.matcher) && !STRICT_ASSERT_MATCHERS.has(base.matcher))
    return false
  if (base.family === "expect" && base.form.startsWith("not.")) return false
  const truthiness = staticTruthiness(base.expected)
  if (head.matcher === "toBeTruthy" || head.matcher === "ok" || head.matcher === "assert")
    return truthiness === true
  if (head.matcher === "toBeFalsy") return truthiness === false
  if (head.matcher === "toBeDefined")
    return base.expected !== "" && !isUndefinedLiteral(base.expected)
  return false
}

export function compareTests(
  baseTokens: readonly LexToken[],
  baseSource: string,
  headTokens: readonly LexToken[],
  headSource: string,
): TestComparison {
  const before = extractTests(baseTokens, baseSource)
  const after = extractTests(headTokens, headSource)
  const baseByKey = new Map<string, TestBlock[]>()
  const headByKey = new Map<string, TestBlock[]>()
  for (const block of before.tests) {
    const current = baseByKey.get(block.key) ?? []
    current.push(block)
    baseByKey.set(block.key, current)
  }
  for (const block of after.tests) {
    const current = headByKey.get(block.key) ?? []
    current.push(block)
    headByKey.set(block.key, current)
  }

  const changes: PairedTestChange[] = []
  const ambiguousKeys: string[] = []
  let exceededLimit = false
  for (const [key, baseBlocks] of baseByKey) {
    const headBlocks = headByKey.get(key)
    if (!headBlocks) continue
    if (baseBlocks.length !== 1 || headBlocks.length !== 1) {
      ambiguousKeys.push(key)
      continue
    }
    const base = baseBlocks[0]!
    const head = headBlocks[0]!
    if (head.skipped && !base.skipped) changes.push({ rule: "test-skipped", base, head })
    if (!base.assertionsComplete || !head.assertionsComplete) continue
    if (
      base.assertions.length > MAX_ASSERTIONS_PER_TEST ||
      head.assertions.length > MAX_ASSERTIONS_PER_TEST
    ) {
      exceededLimit = true
      continue
    }

    const aligned = alignAssertions(base.assertions, head.assertions)
    for (const [baseAssertion, headAssertion] of aligned.changed) {
      if (weakenedMatcher(baseAssertion, headAssertion)) {
        changes.push({
          rule: "strict-assertion-loosened",
          base,
          head,
          baseAssertion,
          headAssertion,
        })
      } else if (
        baseAssertion.family === "expect" &&
        headAssertion.family === "expect" &&
        baseAssertion.form === headAssertion.form &&
        baseAssertion.expected !== "" &&
        headAssertion.wildcard
      ) {
        changes.push({
          rule: "expected-value-widened",
          base,
          head,
          baseAssertion,
          headAssertion,
        })
      }
    }
    if (head.assertions.length < base.assertions.length) {
      for (const assertion of aligned.removed)
        changes.push({ rule: "assertion-removed", base, head, assertion })
    }
  }
  return {
    changes,
    ambiguousKeys: [...new Set(ambiguousKeys)].sort(),
    exceededLimit,
    unsupportedSyntax: before.unsupportedSyntax || after.unsupportedSyntax,
  }
}

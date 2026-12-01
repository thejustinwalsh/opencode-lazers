import { expect, test } from "bun:test"
import {
  TEST_COMMENT_MAX_SOURCE_BYTES,
  type PinnedBoundedReader,
  type TestCommentInput,
  type TestCommentReadRequest,
  type TestCommentReadResult,
} from "../../../src/code-review/providers/test-comment/contract.ts"
import { analyzeTestCommentFacts } from "../../../src/code-review/providers/test-comment/provider.ts"

const comparisonID = "a".repeat(64)
const taskID = "11111111-1111-4111-8111-111111111111"
const projectID = "test-project"
const baseRevision = "b".repeat(40)
const headRevision = "c".repeat(40)

function identity(
  side: "base" | "head",
  path: string,
  revision = side === "base" ? baseRevision : headRevision,
) {
  return {
    version: 1 as const,
    projectID,
    taskID,
    planID: null,
    attemptID: null,
    comparisonID,
    mode: "attempt" as const,
    side,
    path,
    revision,
  }
}

function pair(path: string, basePath = path, headPath = path) {
  return {
    base: identity("base", basePath),
    head: identity("head", headPath),
  }
}

function added(path: string) {
  return { base: null, head: identity("head", path) }
}

function sourceFiles(contents: ReadonlyMap<string, string>) {
  return {
    async read(
      request: TestCommentReadRequest,
      _signal: AbortSignal,
    ): Promise<TestCommentReadResult> {
      expect(request.range).toEqual({ startLine: 1, endLine: 20_000 })
      expect(request.maxBytes).toBe(TEST_COMMENT_MAX_SOURCE_BYTES)
      const key = `${request.source.side}\n${request.source.path}`
      const text = contents.get(key)
      if (text === undefined) throw new Error(`No fixture for ${key}`)
      return {
        source: request.source,
        range: {
          startLine: 1,
          endLine: Math.max(1, text.split(/\r\n|\r|\n/).length),
        },
        text,
        complete: true,
      }
    },
  } satisfies PinnedBoundedReader
}

function fixtureReader(files: Record<string, string>) {
  return sourceFiles(
    new Map(Object.entries(files).map(([key, value]) => [key.replace("|", "\n"), value])),
  )
}

function location(
  side: "base" | "head",
  path: string,
  startLine: number,
  startCol: number,
  endLine: number,
  endCol: number,
) {
  return { side, path, range: { startLine, startCol, endLine, endCol } }
}

test("pairs pinned tests and reports skipped, loosened, removed, changed and untouched evidence", async () => {
  const baseTest = [
    'describe("answer", () => {',
    '  test("strict matcher", () => {',
    "    expect(answer()).toBe(42)",
    "  })",
    '  test("removed check", () => {',
    "    expect(left).toEqual(1)",
    "    expect(right).toBe(2)",
    "  })",
    '  test("skip test", () => {',
    "    expect(answer()).toBe(1)",
    "  })",
    "})",
    "",
  ].join("\n")
  const headTest = [
    'describe("answer", () => {',
    '  test("strict matcher", () => {',
    "    expect(answer()).toBeTruthy()",
    "  })",
    '  test("removed check", () => {',
    "    expect(left).toEqual(1)",
    "  })",
    `  ${["test", "skip"].join(".")}("skip test", () => {`,
    "    expect(answer()).toBe(1)",
    "  })",
    "})",
    "",
  ].join("\n")
  const untouchedTest = 'test("still there", () => { expect(value).toBe(1) })\n'
  const input: TestCommentInput = {
    comparisonID,
    files: [pair("test/answer.test.ts"), pair("test/untouched.test.ts")],
    pairedTests: [
      {
        source: pair("src/answer.ts"),
        test: pair("test/answer.test.ts"),
      },
      {
        source: pair("src/value.ts"),
        test: pair("test/untouched.test.ts"),
      },
    ],
  }
  const reader = fixtureReader({
    "base|src/answer.ts": "export const answer = 1\n",
    "head|src/answer.ts": "export const answer = 2\n",
    "base|src/value.ts": "export const value = 1\n",
    "head|src/value.ts": "export const value = 2\n",
    "base|test/answer.test.ts": baseTest,
    "head|test/answer.test.ts": headTest,
    "base|test/untouched.test.ts": untouchedTest,
    "head|test/untouched.test.ts": untouchedTest,
  })

  const result = await analyzeTestCommentFacts(input, reader, new AbortController().signal)
  expect(result.coverage).toMatchObject({ status: "complete", gaps: [] })
  expect(result.facts.map((fact) => fact.rule)).toContain("paired-test-changed")
  expect(result.facts.map((fact) => fact.rule)).toContain("paired-test-untouched")
  const loosened = result.facts.find((fact) => fact.rule === "strict-assertion-loosened")
  const removed = result.facts.find((fact) => fact.rule === "assertion-removed")
  const skipped = result.facts.find((fact) => fact.rule === "test-skipped")
  expect(loosened?.subject).toEqual(location("head", "test/answer.test.ts", 3, 4, 3, 33))
  expect(loosened?.related).toEqual([location("base", "test/answer.test.ts", 3, 4, 3, 29)])
  expect(removed?.subject).toEqual(location("base", "test/answer.test.ts", 7, 4, 7, 25))
  expect(removed?.related).toEqual([location("head", "test/answer.test.ts", 5, 2, 7, 4)])
  expect(skipped?.subject).toEqual(location("head", "test/answer.test.ts", 8, 2, 10, 4))
  expect(result.resultID).toBe(
    (await analyzeTestCommentFacts(input, reader, new AbortController().signal)).resultID,
  )
})

test("new and reordered tests and unrelated same-title assertions are not weakened", async () => {
  const base = [
    'test("first", () => { expect(left).toBe(1) })',
    'test("second", () => { expect(right).toEqual(2) })',
    'test("same name", () => { expect(original).toBe(1) })',
    'test("incomparable", () => { expect(value).toBe(0) })',
    "",
  ].join("\n")
  const head = [
    'test("second", () => { expect(right).toEqual(2) })',
    'test("new test", () => { expect(newValue).toBeTruthy() })',
    'test("same name", () => { expect(unrelated).toBeTruthy() })',
    'test("incomparable", () => { expect(value).toBeTruthy() })',
    'test("first", () => { expect(left).toBe(1) })',
    "",
  ].join("\n")
  const result = await analyzeTestCommentFacts(
    {
      comparisonID,
      files: [pair("test/reordered.test.ts")],
      pairedTests: [],
    },
    fixtureReader({
      "base|test/reordered.test.ts": base,
      "head|test/reordered.test.ts": head,
    }),
    new AbortController().signal,
  )
  expect(result.facts).toEqual([])
  expect(result.coverage).toMatchObject({ status: "complete", gaps: [] })
})

test("function and expression callbacks preserve weakened assertion evidence", async () => {
  const result = await analyzeTestCommentFacts(
    {
      comparisonID,
      files: [pair("test/callbacks.test.ts")],
      pairedTests: [],
    },
    fixtureReader({
      "base|test/callbacks.test.ts": [
        'test("function", function () { expect(value).toBe(1) })',
        'test("expression", () => expect(other).toBe(2))',
        "",
      ].join("\n"),
      "head|test/callbacks.test.ts": [
        'test("function", function () { expect(value).toBeTruthy() })',
        'test("expression", () => expect(other).toBeTruthy())',
        "",
      ].join("\n"),
    }),
    new AbortController().signal,
  )
  const changes = result.facts.filter((fact) => fact.rule === "strict-assertion-loosened")
  expect(changes).toHaveLength(2)
  expect(changes.map((fact) => fact.subject.range.startLine)).toEqual([1, 2])
  expect(result.coverage).toMatchObject({ status: "complete", gaps: [] })
})

test("changed comments identify restated docs and commented code, not prose, strings or unchanged occurrences", async () => {
  const base = [
    "/** Loads a user from persisted cache. */",
    "export function getUser(id: string): User { return fetch(id) }",
    "// unchanged comment",
    'const marker = "// const fake = 1;"',
    "",
  ].join("\n")
  const head = [
    "/** Gets the user. */",
    "export function getUser(id: string): User { return fetch(id) }",
    "// unchanged comment",
    "// const oldValue = getUser('x');",
    "// return oldValue();",
    "// Explains why the guard protects remote callers.",
    'const marker = "// const fake = 1;"',
    "/** Fetches cached profiles before using the remote fallback. */",
    "export function loadProfile(id: string): Profile { return fetch(id) }",
    "",
  ].join("\n")
  const result = await analyzeTestCommentFacts(
    {
      comparisonID,
      files: [pair("src/users.ts")],
      pairedTests: [],
    },
    fixtureReader({
      "base|src/users.ts": base,
      "head|src/users.ts": head,
    }),
    new AbortController().signal,
  )
  expect(result.coverage).toMatchObject({ status: "complete", gaps: [] })
  expect(result.facts.map((fact) => fact.rule)).toEqual([
    "doc-restates-signature",
    "commented-out-code",
    "commented-out-code",
  ])
  expect(result.facts[0]).toMatchObject({
    subject: location("head", "src/users.ts", 1, 0, 1, 21),
    related: [location("head", "src/users.ts", 2, 0, 2, 41)],
    data: { commentKind: "documentation", targetName: "getUser" },
  })
  expect(result.facts[1]).toMatchObject({
    subject: location("head", "src/users.ts", 4, 0, 4, 33),
    data: { commentKind: "ordinary", statementCount: 1 },
  })
  expect(result.facts[2]).toMatchObject({
    subject: location("head", "src/users.ts", 5, 0, 5, 21),
    data: { commentKind: "ordinary", statementCount: 1 },
  })
})

test("only parser-confirmed comments produce observations, with UTF-16 pinned columns", async () => {
  const path = "src/view.tsx"
  const result = await analyzeTestCommentFacts(
    { comparisonID, files: [added(path)], pairedTests: [] },
    fixtureReader({
      [`head|${path}`]: [
        "export const view = <div>",
        "  // const example = 1;",
        "</div>",
        'const label = "😺"; // const obsolete = 2;',
        "void label;",
      ].join("\r\n"),
    }),
    new AbortController().signal,
  )
  expect(result.coverage).toMatchObject({ status: "complete", gaps: [] })
  expect(result.facts.map(({ rule, subject }) => ({ rule, subject }))).toEqual([
    { rule: "commented-out-code", subject: location("head", path, 4, 20, 4, 42) },
  ])
})

test("documentation ranges stop at the binding signature and prose is not commented-out code", async () => {
  const path = "src/count.ts"
  const result = await analyzeTestCommentFacts(
    { comparisonID, files: [added(path)], pairedTests: [] },
    fixtureReader({
      [`head|${path}`]: [
        "/** Total count. */",
        "export const totalCount = 2",
        "export function calculate() { return totalCount }",
        "// import the helper before running the script",
        '// import { old } from "./old";',
      ].join("\n"),
    }),
    new AbortController().signal,
  )
  expect(result.facts.map(({ rule, subject, related }) => ({ rule, subject, related }))).toEqual([
    {
      rule: "doc-restates-signature",
      subject: location("head", path, 1, 0, 1, 19),
      related: [location("head", path, 2, 0, 2, 23)],
    },
    { rule: "commented-out-code", subject: location("head", path, 5, 0, 5, 31), related: [] },
  ])
})

test("comment alignment limits produce an explicit coverage gap", async () => {
  const manyComments = Array.from({ length: 1_001 }, (_, index) => `// note ${index}`).join("\n")
  const result = await analyzeTestCommentFacts(
    {
      comparisonID,
      files: [pair("src/comments.ts")],
      pairedTests: [],
    },
    fixtureReader({
      "base|src/comments.ts": manyComments,
      "head|src/comments.ts": manyComments,
    }),
    new AbortController().signal,
  )
  expect(result.coverage).toMatchObject({
    status: "partial",
    gaps: [
      {
        side: null,
        path: "src/comments.ts",
        reason: "analysis-limit-exceeded",
      },
    ],
  })
})

test("assertion widening requires a broader predicate and supported matcher", async () => {
  const result = await analyzeTestCommentFacts(
    {
      comparisonID,
      files: [pair("test/assertions.test.ts")],
      pairedTests: [],
    },
    fixtureReader({
      "base|test/assertions.test.ts": [
        'test("truthy", () => { expect(value).toBe(1) })',
        'test("incomparable", () => { expect(value).toBe(0) })',
        'test("node assert", () => { assert.strictEqual(value, true) })',
        "",
      ].join("\n"),
      "head|test/assertions.test.ts": [
        'test("truthy", () => { expect(value).toBeTruthy() })',
        'test("incomparable", () => { expect(value).toBeTruthy() })',
        'test("node assert", () => { assert.ok(value) })',
        "",
      ].join("\n"),
    }),
    new AbortController().signal,
  )
  expect(result.facts.map((fact) => fact.rule)).toEqual([
    "strict-assertion-loosened",
    "strict-assertion-loosened",
  ])
  expect(result.coverage).toMatchObject({ status: "complete", gaps: [] })
})

test("unrecognized assertion forms leave a coverage gap", async () => {
  const result = await analyzeTestCommentFacts(
    {
      comparisonID,
      files: [pair("test/custom.test.ts")],
      pairedTests: [],
    },
    fixtureReader({
      "base|test/custom.test.ts": 'test("custom", () => { expect(value).toCustomMatch(1) })\n',
      "head|test/custom.test.ts": 'test("custom", () => { expect(value).toCustomMatch(2) })\n',
    }),
    new AbortController().signal,
  )
  expect(result.facts).toEqual([])
  expect(result.coverage).toMatchObject({
    status: "partial",
    gaps: [
      {
        side: null,
        path: "test/custom.test.ts",
        reason: "unsupported-test-syntax",
      },
    ],
  })
})

test("only comparable predicates widen, even when unchanged assertions are reordered", async () => {
  const path = "test/predicates.test.ts"
  const base = [
    'test("negated", () => { expect(value).toBe(1) })',
    'test("dynamic", () => { expect(value).toBe(expected()) })',
    'test("incompatible", () => { expect(value).toEqual(42) })',
    'test("wildcard", () => { expect(value).toEqual(expect.anything()) })',
    'test("positive", () => { expect(value).toEqual(42) })',
    'test("reordered", () => { expect(value).toBe(1); expect(value).toBeTruthy(); expect(value).toBe(2) })',
  ].join("\n")
  const head = [
    'test("negated", () => { expect(value).not.toBeTruthy() })',
    'test("dynamic", () => { expect(value).toBeDefined() })',
    'test("incompatible", () => { expect(value).toEqual(expect.any(String)) })',
    'test("wildcard", () => { expect(value).toEqual(expect.any(Number)) })',
    'test("positive", () => { expect(value).toEqual(expect.any(Number)) })',
    'test("reordered", () => { expect(value).toBe(2); expect(value).toBeTruthy(); expect(value).toBe(1) })',
  ].join("\n")
  const result = await analyzeTestCommentFacts(
    { comparisonID, files: [pair(path)], pairedTests: [] },
    fixtureReader({ [`base|${path}`]: base, [`head|${path}`]: head }),
    new AbortController().signal,
  )

  expect(result.coverage).toMatchObject({ status: "complete", gaps: [] })
  expect(result.facts.map(({ rule, subject, related }) => ({ rule, subject, related }))).toEqual([
    {
      rule: "expected-value-widened",
      subject: location("head", path, 5, 25, 5, 66),
      related: [location("base", path, 5, 25, 5, 50)],
    },
  ])
})

test("syntax, bounded-read and abort failures remain explicit instead of claiming clean coverage", async () => {
  const broken = pair("test/broken.test.ts")
  const malformed = fixtureReader({
    "base|test/broken.test.ts": "test('broken', () => { expect(value).toBe(1) })\n",
    "head|test/broken.test.ts": "test('broken', () => { expect(value).toBe(\n",
  })
  const parseGap = await analyzeTestCommentFacts(
    { comparisonID, files: [broken], pairedTests: [] },
    malformed,
    new AbortController().signal,
  )
  expect(parseGap.facts).toEqual([])
  expect(parseGap.coverage).toMatchObject({
    status: "partial",
    gaps: [{ side: "head", path: "test/broken.test.ts", reason: "syntax-error" }],
  })

  const readerFailure: PinnedBoundedReader = {
    async read() {
      throw new Error("unavailable source")
    },
  }
  const unavailable = await analyzeTestCommentFacts(
    { comparisonID, files: [broken], pairedTests: [] },
    readerFailure,
    new AbortController().signal,
  )
  expect(unavailable.coverage).toMatchObject({
    status: "unavailable",
    readSources: 0,
    gaps: [
      { side: "base", path: "test/broken.test.ts", reason: "reader-failed" },
      { side: "head", path: "test/broken.test.ts", reason: "reader-failed" },
    ],
  })

  const controller = new AbortController()
  const cancelledReader: PinnedBoundedReader = {
    async read() {
      controller.abort()
      throw new DOMException("cancelled", "AbortError")
    },
  }
  await expect(
    analyzeTestCommentFacts(
      { comparisonID, files: [broken], pairedTests: [] },
      cancelledReader,
      controller.signal,
    ),
  ).rejects.toMatchObject({ name: "AbortError" })
})

test("reader identity and incomplete-range mismatches are coverage gaps", async () => {
  const file = identity("head", "src/range.ts")
  const input: TestCommentInput = { comparisonID, files: [added(file.path)], pairedTests: [] }
  const wrongIdentity: PinnedBoundedReader = {
    async read(request) {
      return {
        source: { ...request.source, path: "src/other.ts" },
        range: { startLine: 1, endLine: 1 },
        text: "export const value = 1\n",
        complete: true,
      }
    },
  }
  const wrongSource = await analyzeTestCommentFacts(
    input,
    wrongIdentity,
    new AbortController().signal,
  )
  expect(wrongSource.coverage.gaps).toContainEqual({
    side: "head",
    path: "src/range.ts",
    reason: "reader-identity-mismatch",
  })

  const partialReader: PinnedBoundedReader = {
    async read(request) {
      return {
        source: request.source,
        range: { startLine: 2, endLine: 2 },
        text: "export const value = 1\n",
        complete: false,
      }
    },
  }
  const partial = await analyzeTestCommentFacts(input, partialReader, new AbortController().signal)
  expect(partial.coverage.gaps).toContainEqual({
    side: "head",
    path: "src/range.ts",
    reason: "reader-range-invalid",
  })
})

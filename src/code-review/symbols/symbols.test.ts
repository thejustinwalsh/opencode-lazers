import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { createStructuralDiffService } from "../structural/service.ts"
import { deriveChangedSections } from "./sections.ts"
import { parseSymbolSource } from "./producer.ts"
import { SYMBOL_PRODUCER_VERSION } from "./manifest.ts"

const digest = (value: string) => createHash("sha256").update(value).digest("hex")

test("pinned grammars extract TypeScript, TSX, JavaScript, Rust, and Python declarations", async () => {
  const fixtures = [
    {
      path: "src/value.ts",
      source: "export function value(input: number): number { return input + 1 }\n",
      name: "value",
      kind: "function",
      exactText: "export function value(input: number): number { return input + 1 }",
    },
    {
      path: "src/view.tsx",
      source: "export function View() { return <main /> }\n",
      name: "View",
      kind: "function",
      exactText: "export function View() { return <main /> }",
    },
    {
      path: "src/value.js",
      source: "export function value(input) { return input + 1 }\n",
      name: "value",
      kind: "function",
      exactText: "export function value(input) { return input + 1 }",
    },
    {
      path: "src/value.rs",
      source:
        "pub struct Counter { value: i32 }\nimpl Counter { pub fn value(&self) -> i32 { self.value } }\n",
      name: "Counter",
      kind: "type",
      exactText: "pub struct Counter { value: i32 }",
    },
    {
      path: "src/value.py",
      source: "class Counter:\n    def value(self) -> int:\n        return 1\n",
      name: "Counter",
      kind: "class",
      exactText: "class Counter:\n    def value(self) -> int:\n        return 1",
    },
  ] as const
  const results = await Promise.all(
    fixtures.map((fixture, index) =>
      parseSymbolSource(
        fixture.path,
        fixture.source,
        (index + 1).toString(16).padStart(64, "0"),
        new AbortController().signal,
      ),
    ),
  )
  for (const [index, result] of results.entries()) {
    expect(result.state, fixtures[index]!.path).toBe("parsed")
    const symbol = result.facts.find((fact) => fact.symbol.name === fixtures[index]!.name)
    expect(symbol?.symbol.kind).toBe(fixtures[index]!.kind)
    expect(symbol?.symbol.textHash).toBe(digest(fixtures[index]!.exactText))
  }
  const rustMethod = results[3]!.facts.find((fact) => fact.symbol.name === "value")
  const rustImpl = results[3]!.facts.find((fact) => fact.symbol.kind === "impl")
  expect(rustMethod?.symbol.qualifiedName).toBe("Counter::value")
  expect(rustMethod?.symbol.parent).toBe(rustImpl?.symbol.id)
  const pythonMethod = results[4]!.facts.find(
    (fact) => fact.symbol.name === "value" && fact.symbol.kind === "method",
  )
  const pythonClass = results[4]!.facts.find((fact) => fact.symbol.name === "Counter")
  expect(pythonMethod?.symbol.parent).toBe(pythonClass?.symbol.id)
  expect(SYMBOL_PRODUCER_VERSION).toContain("tree-sitter-typescript@0.23.2")
})

test("unsupported, malformed, oversized, and cancelled source do not claim parsed symbols", async () => {
  const signal = new AbortController().signal
  await expect(parseSymbolSource("notes.txt", "not code", "1".repeat(64), signal)).resolves.toEqual(
    { state: "no-grammar", facts: [] },
  )
  await expect(
    parseSymbolSource("src/broken.ts", "export function {", "2".repeat(64), signal),
  ).resolves.toEqual({ state: "syntax-error", facts: [] })
  await expect(
    parseSymbolSource("src/large.ts", "x".repeat(2_000_001), "3".repeat(64), signal),
  ).resolves.toEqual({ state: "unavailable", facts: [] })

  const controller = new AbortController()
  const pending = parseSymbolSource(
    "src/cancelled.ts",
    `export const value = ${JSON.stringify("x".repeat(500_000))}`,
    "4".repeat(64),
    controller.signal,
  )
  controller.abort()
  await expect(pending).rejects.toMatchObject({ name: "AbortError" })
})

test("symbol facts redact credential text before leaving the parser worker", async () => {
  const credential = "ghp_abcdefghijklmnopqrstuvwxyz0123456789"
  const bareToken = "plain-secret-value-without-a-provider-prefix"
  const result = await parseSymbolSource(
    "src/secrets.ts",
    `export function read(token: string = "${bareToken}", password = "${credential}") { return token }\n`,
    "5".repeat(64),
    new AbortController().signal,
  )
  expect(result.state).toBe("parsed")
  const facts = JSON.stringify(result.facts)
  expect(facts).not.toContain(credential)
  expect(facts).not.toContain(bareToken)
  expect(result.facts[0]?.symbol.signature).toContain("<redacted>")
})

test("typed camel and snake access-token defaults are redacted before worker IPC", async () => {
  const fixtures = [
    {
      name: "camel",
      canary: "typed-accessToken-canary-value",
      source:
        'export function camel(accessToken: string = "typed-accessToken-canary-value") { return true }\n',
    },
    {
      name: "snake",
      canary: "typed-access_token-canary-value",
      source:
        'export function snake(access_token: string = "typed-access_token-canary-value") { return true }\n',
    },
  ] as const
  const results = await Promise.all(
    fixtures.map((fixture, index) =>
      parseSymbolSource(
        "src/access-token.ts",
        fixture.source,
        (index + 20).toString(16).padStart(64, "0"),
        new AbortController().signal,
      ),
    ),
  )

  for (const [index, fixture] of fixtures.entries()) {
    const result = results[index]!
    expect(result.state).toBe("parsed")
    expect(JSON.stringify(result.facts)).not.toContain(fixture.canary)
    expect(
      result.facts.find((fact) => fact.symbol.name === fixture.name)?.symbol.signature,
    ).toContain("<redacted>")
  }
})

test("symbol ranges use UTF-16 columns after multibyte source text", async () => {
  const source = 'const candle = "🕯"; export function measure() { return "💀" }\n'
  const result = await parseSymbolSource(
    "src/measure.ts",
    source,
    "f".repeat(64),
    new AbortController().signal,
  )
  const symbol = result.facts.find((fact) => fact.symbol.name === "measure")?.symbol
  const line = source.split("\n")[0]!
  expect(symbol?.range).toEqual({
    startLine: 1,
    startCol: line.indexOf("export"),
    endLine: 1,
    endCol: line.length,
  })
})

test("changed tokens after astral Unicode are owned by their UTF-16 symbol range", async () => {
  const base = 'const candle = "🕯"; export function measure() { return "a" }\n'
  const head = 'const candle = "🕯"; export function measure() { return "b" }\n'
  const [baseIndex, headIndex, diff] = await Promise.all([
    parseSymbolSource("src/measure.ts", base, "1".repeat(64), new AbortController().signal),
    parseSymbolSource("src/measure.ts", head, "2".repeat(64), new AbortController().signal),
    createStructuralDiffService().compare({
      identity: { comparisonID: "unicode-sections", sourceID: "unicode-source" },
      request: { path: "src/measure.ts", base, head },
    }),
  ])
  expect(diff?.diff.engine).toBe("difftastic")
  const sections = deriveChangedSections({
    sectionsID: "2".repeat(64),
    producerVersion: SYMBOL_PRODUCER_VERSION,
    diff: diff!.diff,
    base: { path: "src/measure.ts", text: base, facts: baseIndex.facts },
    head: { path: "src/measure.ts", text: head, facts: headIndex.facts },
  })
  expect(
    sections.some(
      (section) =>
        section.kind === "symbol" && section.name === "measure" && section.change === "body",
    ),
  ).toBe(true)
})

test("nested declarations keep parents and changed tokens with the innermost symbol", async () => {
  const base = [
    "export function outer() {",
    "  function inner() { return 1 }",
    "  return inner()",
    "}",
    "",
  ].join("\n")
  const head = [
    "export function outer() {",
    "  function inner() { return 2 }",
    "  return inner()",
    "}",
    "",
  ].join("\n")
  const [baseIndex, headIndex, diff] = await Promise.all([
    parseSymbolSource("src/nested.ts", base, "a".repeat(64), new AbortController().signal),
    parseSymbolSource("src/nested.ts", head, "b".repeat(64), new AbortController().signal),
    createStructuralDiffService().compare({
      identity: { comparisonID: "nested", sourceID: "nested-source" },
      request: { path: "src/nested.ts", base, head },
    }),
  ])
  const baseOuter = baseIndex.facts.find((fact) => fact.symbol.name === "outer")
  const baseInner = baseIndex.facts.find((fact) => fact.symbol.name === "inner")
  const headOuter = headIndex.facts.find((fact) => fact.symbol.name === "outer")
  const headInner = headIndex.facts.find((fact) => fact.symbol.name === "inner")
  expect(baseInner?.symbol.parent).toBe(baseOuter?.symbol.id)
  expect(headInner?.symbol.parent).toBe(headOuter?.symbol.id)

  const sections = deriveChangedSections({
    sectionsID: "c".repeat(64),
    producerVersion: SYMBOL_PRODUCER_VERSION,
    diff: diff!.diff,
    base: { path: "src/nested.ts", text: base, facts: baseIndex.facts },
    head: { path: "src/nested.ts", text: head, facts: headIndex.facts },
  })
  expect(
    sections.filter(
      (section) => section.kind === "symbol" && ["outer", "inner"].includes(section.name),
    ),
  ).toMatchObject([{ kind: "symbol", name: "inner", change: "body" }])
})

test("duplicate overloads pair by occurrence and retain the changed signature range", async () => {
  const base = [
    "export function choose(value: string): string",
    "export function choose(value: number): number",
    "export function choose(value: any): any { return value }",
    "",
  ].join("\n")
  const head = [
    "export function choose(value: string): string",
    "export function choose(value: boolean): boolean",
    "export function choose(value: any): any { return value }",
    "",
  ].join("\n")
  const [baseIndex, headIndex, diff] = await Promise.all([
    parseSymbolSource("src/overloads.ts", base, "d".repeat(64), new AbortController().signal),
    parseSymbolSource("src/overloads.ts", head, "e".repeat(64), new AbortController().signal),
    createStructuralDiffService().compare({
      identity: { comparisonID: "overloads", sourceID: "overloads-source" },
      request: { path: "src/overloads.ts", base, head },
    }),
  ])
  const overloads = (facts: typeof baseIndex.facts) =>
    facts.filter((fact) => fact.symbol.qualifiedName === "choose")
  expect(overloads(baseIndex.facts).map((fact) => fact.occurrence)).toEqual([0, 1, 2])
  expect(overloads(headIndex.facts).map((fact) => fact.occurrence)).toEqual([0, 1, 2])

  const sections = deriveChangedSections({
    sectionsID: "f".repeat(64),
    producerVersion: SYMBOL_PRODUCER_VERSION,
    diff: diff!.diff,
    base: { path: "src/overloads.ts", text: base, facts: baseIndex.facts },
    head: { path: "src/overloads.ts", text: head, facts: headIndex.facts },
  })
  expect(sections.filter((section) => section.kind === "symbol")).toMatchObject([
    {
      kind: "symbol",
      name: "choose",
      change: "sig",
      baseRange: { startLine: 2 },
      headRange: { startLine: 2 },
    },
  ])
})

test("overload insertion pairs existing declarations by content before occurrence", async () => {
  const base = [
    "export function choose(value: string): string",
    "export function choose(value: number): number",
    "export function choose(value: any): any { return value }",
    "",
  ].join("\n")
  const head = [
    "export function choose(value: boolean): boolean",
    "export function choose(value: string): string",
    "export function choose(value: number): number",
    "export function choose(value: any): any { return value }",
    "",
  ].join("\n")
  const [baseIndex, headIndex, diff] = await Promise.all([
    parseSymbolSource("src/overloads.ts", base, "1".repeat(64), new AbortController().signal),
    parseSymbolSource("src/overloads.ts", head, "2".repeat(64), new AbortController().signal),
    createStructuralDiffService().compare({
      identity: { comparisonID: "overload-insert", sourceID: "overload-source" },
      request: { path: "src/overloads.ts", base, head },
    }),
  ])
  expect(diff?.diff.engine).toBe("difftastic")

  const sections = deriveChangedSections({
    sectionsID: "3".repeat(64),
    producerVersion: SYMBOL_PRODUCER_VERSION,
    diff: diff!.diff,
    base: { path: "src/overloads.ts", text: base, facts: baseIndex.facts },
    head: { path: "src/overloads.ts", text: head, facts: headIndex.facts },
  })
  const symbols = sections.filter((section) => section.kind === "symbol")
  expect(symbols).toHaveLength(1)
  expect(symbols[0]).toMatchObject({
    kind: "symbol",
    name: "choose",
    change: "new",
    baseRange: null,
    headRange: { startLine: 1 },
  })
})

test("same-local children pair under a renamed parent", async () => {
  const base = ["export class Before {", "  value() { return 1 }", "}", ""].join("\n")
  const head = ["export class After {", "  value() { return 1 }", "}", ""].join("\n")
  const [baseIndex, headIndex, diff] = await Promise.all([
    parseSymbolSource("src/renamed-parent.ts", base, "4".repeat(64), new AbortController().signal),
    parseSymbolSource("src/renamed-parent.ts", head, "5".repeat(64), new AbortController().signal),
    createStructuralDiffService().compare({
      identity: { comparisonID: "renamed-parent", sourceID: "renamed-parent-source" },
      request: { path: "src/renamed-parent.ts", base, head },
    }),
  ])
  expect(diff?.diff.engine).toBe("difftastic")

  const sections = deriveChangedSections({
    sectionsID: "6".repeat(64),
    producerVersion: SYMBOL_PRODUCER_VERSION,
    diff: diff!.diff,
    base: { path: "src/renamed-parent.ts", text: base, facts: baseIndex.facts },
    head: { path: "src/renamed-parent.ts", text: head, facts: headIndex.facts },
  })
  expect(sections.filter((section) => section.kind === "symbol")).toMatchObject([
    { kind: "symbol", name: "After", change: "renamed" },
  ])
  expect(sections.some((section) => section.kind === "symbol" && section.name === "value")).toBe(
    false,
  )
})

test("section classification keeps changed declarations, outside lines, and exact text evidence", async () => {
  const base = [
    "import { before } from './before'",
    "export function calculate(value: number): number {",
    "  return value + 1",
    "}",
    "",
  ].join("\n")
  const head = [
    "import { after } from './after'",
    "export function calculate(value: number): number {",
    "  return value + 2",
    "}",
    "",
  ].join("\n")
  const [baseIndex, headIndex, diff] = await Promise.all([
    parseSymbolSource("src/calculate.ts", base, "6".repeat(64), new AbortController().signal),
    parseSymbolSource("src/calculate.ts", head, "7".repeat(64), new AbortController().signal),
    createStructuralDiffService().compare({
      identity: { comparisonID: "sections-fixture", sourceID: "source-fixture" },
      request: { path: "src/calculate.ts", base, head },
    }),
  ])
  expect(diff?.diff.engine).toBe("difftastic")
  const sections = deriveChangedSections({
    sectionsID: "8".repeat(64),
    producerVersion: SYMBOL_PRODUCER_VERSION,
    diff: diff!.diff,
    base: { path: "src/calculate.ts", text: base, facts: baseIndex.facts },
    head: { path: "src/calculate.ts", text: head, facts: headIndex.facts },
  })
  expect(
    sections.some(
      (section) =>
        section.kind === "symbol" && section.name === "calculate" && section.change === "body",
    ),
  ).toBe(true)
  expect(sections.some((section) => section.kind === "outside")).toBe(true)
  const calculate = sections.find(
    (section) => section.kind === "symbol" && section.name === "calculate",
  )
  expect(calculate?.kind).toBe("symbol")
  if (calculate?.kind === "symbol") {
    expect(calculate.baseSymbol?.textHash).toBe(
      digest("export function calculate(value: number): number {\n  return value + 1\n}"),
    )
    expect(calculate.headSymbol?.textHash).toBe(
      digest("export function calculate(value: number): number {\n  return value + 2\n}"),
    )
    expect(calculate.additions).toBeGreaterThan(0)
    expect(calculate.deletions).toBeGreaterThan(0)
  }
  expect(
    deriveChangedSections({
      sectionsID: "c".repeat(64),
      producerVersion: SYMBOL_PRODUCER_VERSION,
      diff: { ...diff!.diff, engine: "line" },
      base: { path: "src/calculate.ts", text: base, facts: baseIndex.facts },
      head: { path: "src/calculate.ts", text: head, facts: headIndex.facts },
    }),
  ).toEqual([])
})

test("signature and formatting-only edits stay distinct from body changes", async () => {
  const base = "export function measure(value: number): number { return value + 1 }\n"
  const cases = [
    {
      head: "export function measure(value: string): number { return value.length }\n",
      change: "sig",
    },
    {
      head: "export function measure( value:number ):number {return value+1}\n",
      change: "format",
    },
    {
      head: "export function measure(value: number): number { /* changed note */ return value + 1 }\n",
      change: "format",
    },
  ] as const

  for (const [index, { head, change }] of cases.entries()) {
    const [baseIndex, headIndex, diff] = await Promise.all([
      parseSymbolSource("src/measure.ts", base, "d".repeat(64), new AbortController().signal),
      parseSymbolSource("src/measure.ts", head, "e".repeat(64), new AbortController().signal),
      createStructuralDiffService().compare({
        identity: {
          comparisonID: `classification-${index}`,
          sourceID: `classification-src-${index}`,
        },
        request: { path: "src/measure.ts", base, head },
      }),
    ])
    expect(diff?.diff.engine).toBe("difftastic")
    const sections = deriveChangedSections({
      sectionsID: (index + 10).toString(16).repeat(64).slice(0, 64),
      producerVersion: SYMBOL_PRODUCER_VERSION,
      diff: diff!.diff,
      base: { path: "src/measure.ts", text: base, facts: baseIndex.facts },
      head: { path: "src/measure.ts", text: head, facts: headIndex.facts },
    })
    expect(
      sections.some(
        (section) =>
          section.kind === "symbol" && section.name === "measure" && section.change === change,
      ),
    ).toBe(true)
    if (change === "format") {
      const baseSymbol = baseIndex.facts.find((fact) => fact.symbol.name === "measure")?.symbol
      const headSymbol = headIndex.facts.find((fact) => fact.symbol.name === "measure")?.symbol
      expect(headSymbol?.contentHash).toBe(baseSymbol?.contentHash)
      expect(headSymbol?.textHash).not.toBe(baseSymbol?.textHash)
    }
  }
})

test("JavaScript quote-style changes are formatting with distinct exact-text hashes", async () => {
  const base = 'export function label() { return "candle" }\n'
  const head = "export function label() { return 'candle' }\n"
  const [baseIndex, headIndex, diff] = await Promise.all([
    parseSymbolSource("src/label.js", base, "3".repeat(64), new AbortController().signal),
    parseSymbolSource("src/label.js", head, "4".repeat(64), new AbortController().signal),
    createStructuralDiffService().compare({
      identity: { comparisonID: "quote-style", sourceID: "quote-source" },
      request: { path: "src/label.js", base, head },
    }),
  ])
  const baseSymbol = baseIndex.facts.find((fact) => fact.symbol.name === "label")?.symbol
  const headSymbol = headIndex.facts.find((fact) => fact.symbol.name === "label")?.symbol
  expect(baseSymbol?.contentHash).toBe(headSymbol?.contentHash)
  expect(baseSymbol?.textHash).not.toBe(headSymbol?.textHash)

  const sections = deriveChangedSections({
    sectionsID: "5".repeat(64),
    producerVersion: SYMBOL_PRODUCER_VERSION,
    diff: diff!.diff,
    base: { path: "src/label.js", text: base, facts: baseIndex.facts },
    head: { path: "src/label.js", text: head, facts: headIndex.facts },
  })
  expect(
    sections.some(
      (section) =>
        section.kind === "symbol" && section.name === "label" && section.change === "format",
    ),
  ).toBe(true)
})

test("optional trailing commas normalize without erasing singleton tuple commas", async () => {
  const base = "export function carry(x: number) { return [x] }\n"
  const formatted = "export function carry(x: number,) { return [x,] }\n"
  const [baseIndex, formattedIndex] = await Promise.all([
    parseSymbolSource("src/carry.ts", base, "a".repeat(64), new AbortController().signal),
    parseSymbolSource("src/carry.ts", formatted, "b".repeat(64), new AbortController().signal),
  ])
  const baseFact = baseIndex.facts.find((fact) => fact.symbol.name === "carry")
  const formattedFact = formattedIndex.facts.find((fact) => fact.symbol.name === "carry")
  expect(baseIndex.state).toBe("parsed")
  expect(formattedIndex.state).toBe("parsed")
  expect(baseFact).toBeDefined()
  expect(formattedFact).toBeDefined()
  expect(typeof baseFact?.signatureHash).toBe("string")
  expect(formattedFact?.symbol.contentHash).toBe(baseFact?.symbol.contentHash)
  expect(formattedFact?.signatureHash).toBe(baseFact?.signatureHash)
  expect(formattedFact?.symbol.textHash).not.toBe(baseFact?.symbol.textHash)

  const [pythonTuple, pythonGrouped, rustTuple, rustScalar] = await Promise.all([
    parseSymbolSource(
      "src/carry.py",
      "def carry(x): return (x,)\n",
      "c".repeat(64),
      new AbortController().signal,
    ),
    parseSymbolSource(
      "src/carry.py",
      "def carry(x): return (x)\n",
      "d".repeat(64),
      new AbortController().signal,
    ),
    parseSymbolSource(
      "src/carry.rs",
      "fn carry(x: i32) -> (i32,) { (x,) }\n",
      "e".repeat(64),
      new AbortController().signal,
    ),
    parseSymbolSource(
      "src/carry.rs",
      "fn carry(x: i32) -> i32 { (x) }\n",
      "f".repeat(64),
      new AbortController().signal,
    ),
  ])
  expect(pythonTuple.state).toBe("parsed")
  expect(pythonGrouped.state).toBe("parsed")
  expect(rustTuple.state).toBe("parsed")
  expect(rustScalar.state).toBe("parsed")
  expect(pythonTuple.facts[0]?.symbol.contentHash).not.toBe(
    pythonGrouped.facts[0]?.symbol.contentHash,
  )
  expect(rustTuple.facts[0]?.symbol.contentHash).not.toBe(rustScalar.facts[0]?.symbol.contentHash)
})

test("Python quote-style changes normalize syntax but retain exact-text hashes", async () => {
  const base = 'def label(): return "candle"\n'
  const head = "def label(): return 'candle'\n"
  const [baseIndex, headIndex, diff] = await Promise.all([
    parseSymbolSource("src/label.py", base, "7".repeat(64), new AbortController().signal),
    parseSymbolSource("src/label.py", head, "8".repeat(64), new AbortController().signal),
    createStructuralDiffService().compare({
      identity: { comparisonID: "python-quote-style", sourceID: "python-quote-source" },
      request: { path: "src/label.py", base, head },
    }),
  ])
  const baseSymbol = baseIndex.facts.find((fact) => fact.symbol.name === "label")?.symbol
  const headSymbol = headIndex.facts.find((fact) => fact.symbol.name === "label")?.symbol
  expect(baseSymbol?.contentHash).toBe(headSymbol?.contentHash)
  expect(baseSymbol?.textHash).not.toBe(headSymbol?.textHash)
  expect(baseIndex.facts[0]?.ownHash).toBe(headIndex.facts[0]?.ownHash)
  expect(baseIndex.facts[0]?.ownTextHash).not.toBe(headIndex.facts[0]?.ownTextHash)

  const variantHashes = await Promise.all(
    [
      'def label(): return "flame"\n',
      'def label(): return "can\\ndle"\n',
      'def label(): return r"candle"\n',
    ].map(async (source, index) => {
      const result = await parseSymbolSource(
        "src/label.py",
        source,
        (index + 10).toString(16).repeat(64).slice(0, 64),
        new AbortController().signal,
      )
      return result.facts.find((fact) => fact.symbol.name === "label")?.symbol.contentHash
    }),
  )
  expect(variantHashes.every((hash) => hash !== baseSymbol?.contentHash)).toBe(true)

  const sections = deriveChangedSections({
    sectionsID: "9".repeat(64),
    producerVersion: SYMBOL_PRODUCER_VERSION,
    diff: diff!.diff,
    base: { path: "src/label.py", text: base, facts: baseIndex.facts },
    head: { path: "src/label.py", text: head, facts: headIndex.facts },
  })
  expect(
    sections.some(
      (section) =>
        section.kind === "symbol" && section.name === "label" && section.change === "format",
    ),
  ).toBe(true)
})

test("renames and declaration reordering are reported without inventing changed lines", async () => {
  const base = [
    "export function first(value: number) { return value + 1 }",
    "export function second(value: number) { return value + 2 }",
    "export function third(value: number) { return value + 3 }",
    "",
  ].join("\n")
  const head = [
    "export function third(value: number) { return value + 3 }",
    "export function second(value: number) { return value + 2 }",
    "export function renamed(value: number) { return value + 1 }",
    "",
  ].join("\n")
  const [baseIndex, headIndex, diff] = await Promise.all([
    parseSymbolSource("src/moves.ts", base, "9".repeat(64), new AbortController().signal),
    parseSymbolSource("src/moves.ts", head, "a".repeat(64), new AbortController().signal),
    createStructuralDiffService().compare({
      identity: { comparisonID: "move-fixture", sourceID: "move-source" },
      request: { path: "src/moves.ts", base, head },
    }),
  ])
  expect(diff?.diff.engine).toBe("difftastic")
  const sections = deriveChangedSections({
    sectionsID: "b".repeat(64),
    producerVersion: SYMBOL_PRODUCER_VERSION,
    diff: diff!.diff,
    base: { path: "src/moves.ts", text: base, facts: baseIndex.facts },
    head: { path: "src/moves.ts", text: head, facts: headIndex.facts },
  })
  expect(
    sections.some((section) => section.kind === "symbol" && section.change === "renamed"),
  ).toBe(true)
  expect(sections.some((section) => section.kind === "symbol" && section.change === "moved")).toBe(
    true,
  )
  const moved = sections.find((section) => section.kind === "symbol" && section.change === "moved")
  expect(moved?.additions).toBe(0)
  expect(moved?.deletions).toBe(0)
})

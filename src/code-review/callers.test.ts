import { describe, expect, test } from "bun:test"
import { buildCallerGraph } from "./callers.ts"

const symbol = (
  input: Partial<Parameters<typeof buildCallerGraph>[0]["targets"][number]> = {},
) => ({
  id: input.id ?? "target",
  name: input.name ?? "parseTask",
  qualifiedName: input.qualifiedName ?? "parseTask",
  path: input.path ?? "src/task.ts",
  startLine: input.startLine ?? 1,
  endLine: input.endLine ?? 3,
  changed: input.changed,
})

describe("semantic caller graph", () => {
  test("resolves an imported call and labels the caller", async () => {
    const result = await buildCallerGraph({
      targets: [symbol()],
      headSymbols: [
        symbol(),
        symbol({
          id: "caller",
          name: "run",
          qualifiedName: "run",
          path: "src/run.ts",
          startLine: 2,
          endLine: 4,
          changed: true,
        }),
      ],
      files: [
        { path: "src/task.ts", text: "export function parseTask(value) { return value }" },
        {
          path: "src/run.ts",
          text: 'import { parseTask } from "./task"\nexport function run(value) { return parseTask(value) }',
        },
      ],
    })
    expect(result.coverage).toBe("complete")
    expect(result.relations).toEqual([
      expect.objectContaining({
        targetName: "parseTask",
        callerName: "run",
        callerPath: "src/run.ts",
        kind: "call",
        status: "updated",
        resolution: "exact",
        references: 1,
      }),
    ])
  })

  test("does not report an unrelated same-name declaration", async () => {
    const result = await buildCallerGraph({
      targets: [symbol()],
      files: [
        { path: "src/task.ts", text: "export function parseTask(value) { return value }" },
        { path: "src/other.ts", text: "function parseTask(value) { return value }\nparseTask(1)" },
      ],
    })
    expect(result.relations).toHaveLength(0)
  })

  test("distinguishes a non-call reference and records partial coverage", async () => {
    const result = await buildCallerGraph({
      targets: [symbol()],
      files: [
        { path: "src/task.ts", text: "export function parseTask(value) { return value }" },
        {
          path: "src/types.ts",
          text: 'import { parseTask } from "./task"\ntype Handler = typeof parseTask\nconst handler: Handler = parseTask',
        },
      ],
      gaps: ["src/generated.ts"],
    })
    expect(result.coverage).toBe("partial")
    expect(result.reason).toContain("1 file")
    expect(result.relations).toEqual([
      expect.objectContaining({ kind: "reference", status: "unknown", references: 2 }),
    ])
  })

  test("does not count the declaration itself as a caller", async () => {
    const result = await buildCallerGraph({
      targets: [symbol({ startLine: 1, endLine: 4 })],
      files: [
        {
          path: "src/task.ts",
          text: "export function parseTask(value) {\n  return parseTask(value)\n}",
        },
      ],
    })
    expect(result.relations).toHaveLength(1)
    expect(result.relations[0]).toMatchObject({
      callerPath: "src/task.ts",
      kind: "call",
      callerStartLine: 1,
    })
  })

  test("resolves parent imports, keeps aliases tied to their named export, and emits one edge per caller", async () => {
    const result = await buildCallerGraph({
      targets: [
        symbol(),
        symbol({
          id: "other",
          name: "other",
          qualifiedName: "other",
          path: "src/task.ts",
          startLine: 2,
          endLine: 2,
        }),
      ],
      headSymbols: [
        symbol(),
        symbol({
          id: "one",
          name: "one",
          qualifiedName: "one",
          path: "src/feature/run.ts",
          startLine: 2,
          endLine: 2,
        }),
        symbol({
          id: "two",
          name: "two",
          qualifiedName: "two",
          path: "src/feature/run.ts",
          startLine: 3,
          endLine: 3,
        }),
      ],
      files: [
        {
          path: "src/task.ts",
          text: "export function parseTask(value) { return value }\nexport function other(value) { return value }",
        },
        {
          path: "src/feature/run.ts",
          text: 'import { parseTask as parse, other } from "../task"\nexport function one(value) { return parse(value) + parse(value) }\nexport function two(value) { return other(value) }',
        },
      ],
    })
    expect(result.relations).toHaveLength(2)
    expect(result.relations.map((item) => [item.targetName, item.callerName])).toEqual([
      ["parseTask", "one"],
      ["other", "two"],
    ])
    expect(result.relations.find((item) => item.targetName === "parseTask")?.references).toBe(2)
  })

  test("rejects a shadowed imported alias and marks truncated reads partial", async () => {
    const result = await buildCallerGraph({
      targets: [symbol()],
      files: [
        { path: "src/task.ts", text: "export function parseTask(value) { return value }" },
        {
          path: "src/run.ts",
          truncated: true,
          text: 'import { parseTask } from "./task"\nexport function run(parseTask) { return parseTask(1) }',
        },
      ],
    })
    expect(result.relations).toHaveLength(0)
    expect(result.coverage).toBe("partial")
    expect(result.reason).toContain("run.ts")
  })

  test("recognizes an unparenthesized arrow parameter as a shadow", async () => {
    const result = await buildCallerGraph({
      targets: [symbol()],
      files: [
        { path: "src/task.ts", text: "export function parseTask(value) { return value }" },
        {
          path: "src/run.ts",
          text: 'import { parseTask } from "./task"\nconst run = parseTask => parseTask(1)',
        },
      ],
    })
    expect(result.relations).toHaveLength(0)
  })

  test("ignores names in comments and strings", async () => {
    const result = await buildCallerGraph({
      targets: [symbol()],
      files: [
        { path: "src/task.ts", text: "export function parseTask(value) { return value }" },
        {
          path: "src/run.ts",
          text: 'import { parseTask } from "./task"\n// parseTask(1)\nexport function run() { return "parseTask()" }',
        },
      ],
    })
    expect(result.relations).toHaveLength(0)
  })

  test("does not let a nested local shadow an outer imported call", async () => {
    const result = await buildCallerGraph({
      targets: [symbol()],
      headSymbols: [
        symbol(),
        symbol({
          id: "run",
          name: "run",
          qualifiedName: "run",
          path: "src/run.ts",
          startLine: 2,
          endLine: 6,
        }),
      ],
      files: [
        { path: "src/task.ts", text: "export function parseTask(value) { return value }" },
        {
          path: "src/run.ts",
          text: 'import { parseTask } from "./task"\nexport function run(value) { if (value) return parseTask(value); function nested(parseTask) { return parseTask(value) }; return value }',
        },
      ],
    })
    expect(result.relations).toEqual([
      expect.objectContaining({ callerName: "run", references: 1 }),
    ])
  })

  test("does not claim complete coverage for unsupported caller grammars", async () => {
    const result = await buildCallerGraph({
      targets: [symbol()],
      files: [
        { path: "src/task.ts", text: "export function parseTask(value) { return value }" },
        { path: "src/run.py", text: "from .task import parseTask\nparseTask(1)" },
      ],
    })
    expect(result.relations).toHaveLength(0)
    expect(result.coverage).toBe("partial")
    expect(result.reason).toContain("run.py")
    expect(result.filesScanned).toBe(1)
  })

  test("keeps calls and references as separate edges for one caller", async () => {
    const result = await buildCallerGraph({
      targets: [symbol()],
      headSymbols: [
        symbol(),
        symbol({
          id: "run",
          name: "run",
          qualifiedName: "run",
          path: "src/run.ts",
          startLine: 2,
          endLine: 2,
        }),
      ],
      files: [
        { path: "src/task.ts", text: "export function parseTask(value) { return value }" },
        {
          path: "src/run.ts",
          text: 'import { parseTask } from "./task"\nexport function run(value) { const ref = parseTask; return parseTask(value) }',
        },
      ],
    })
    expect(result.relations).toHaveLength(2)
    expect(result.relations.map((item) => item.kind).sort()).toEqual(["call", "reference"])
  })

  test("does not treat methods or member properties with the target name as callers", async () => {
    const result = await buildCallerGraph({
      targets: [symbol()],
      files: [
        { path: "src/task.ts", text: "export function parseTask(value) { return value }" },
        {
          path: "src/run.ts",
          text: 'import { parseTask } from "./task"\nclass Runner { parseTask(value) { return value }\nrun(value) { return this.parseTask(value) } }',
        },
      ],
    })
    expect(result.relations).toHaveLength(0)
  })

  test("marks a relation-limited graph partial", async () => {
    const result = await buildCallerGraph({
      targets: [symbol()],
      files: [
        { path: "src/task.ts", text: "export function parseTask(value) { return value }" },
        { path: "src/one.ts", text: 'import { parseTask } from "./task"\nparseTask(1)' },
        { path: "src/two.ts", text: 'import { parseTask } from "./task"\nparseTask(2)' },
      ],
      limit: 1,
    })
    expect(result.relations).toHaveLength(1)
    expect(result.coverage).toBe("partial")
    expect(result.reason).toContain("Relation limit 1")
  })
})

test("Rust resolves grouped imports, crate paths and associated calls without guessing receiver types or shadowed bindings", async () => {
  const target = symbol({ path: "src/parse.rs", name: "parse", qualifiedName: "parse" })
  const method = symbol({
    path: "src/parse.rs",
    id: "new",
    name: "new",
    qualifiedName: "Parser::new",
  })
  const result = await buildCallerGraph({
    targets: [target, method],
    files: [
      {
        path: target.path,
        text: "pub fn parse() {}\nstruct Parser; impl Parser { fn new() -> Self { parse(); Self } fn make() -> Self { Self::new() } }",
      },
      {
        path: "src/lib.rs",
        text: `use crate::parse::{parse as read,Parser};
 fn execute() { use std::fmt; read(); crate::parse::parse(); Parser::new(); thing.parse(); }
 fn local() { use other::read; read(); }
 fn shadow(read: fn()) { read(); }
 fn other() { let read = || {}; read(); }`,
      },
    ],
  })
  expect(result.filesScanned).toBe(2)
  expect(result.relations.map((e) => [e.callerPath, e.targetName, e.references])).toEqual([
    ["src/lib.rs", "parse", 2],
    ["src/lib.rs", "Parser::new", 1],
    ["src/parse.rs", "parse", 1],
    ["src/parse.rs", "Parser::new", 1],
  ])
})

test("loop and catch bindings and function type parameters hide imported names", async () => {
  const result = await buildCallerGraph({
    targets: [symbol()],
    files: [
      { path: "src/task.ts", text: "export function parseTask() {}" },
      {
        path: "src/use.ts",
        text: `import {parseTask} from './task'
      for(const parseTask of parsers) parseTask()
      for(let parseTask=fn; active;) parseTask()
      try {} catch(parseTask) { parseTask() }
      type Callback = (parseTask: string) => typeof parseTask
      parseTask()`,
      },
    ],
  })
  expect(result.relations.map((e) => [e.kind, e.references, e.callerStartLine])).toEqual([
    ["call", 1, 6],
  ])
})

test("Rust bare imports require a local module and respect local patterns", async () => {
  const root = symbol({ path: "src/parse.rs", name: "parse", qualifiedName: "parse" })
  const inner = { ...root, path: "src/feature/parse.rs", id: "inner" }
  const result = await buildCallerGraph({
    targets: [root, inner, { ...inner, id: "unbound", path: "src/other/parse.rs" }],
    files: [
      { path: root.path, text: "pub fn parse() {}" },
      { path: "src/other/parse.rs", text: "pub fn parse() {}" },
      { path: "src/other/mod.rs", text: "use parse::parse; fn run(){parse();}" },
      { path: inner.path, text: "pub fn parse() -> Vec<fn()> { vec![] }" },
      {
        path: "src/feature/mod.rs",
        text: `mod parse; use parse::parse;
    use crate::parse::parse as root;
    fn run(value: Option<fn()>, next: fn() -> Option<fn()>) {
      for parse in parse() { parse(); }
      if let Some(parse) = value { parse(); }
      while let Some(parse) = next() { parse(); }
      match value { Some(parse) => parse(), None => () }
      parse();
      root();
    }`,
      },
    ],
  })
  expect(result.relations.map((e) => [e.targetID, e.references, e.callerStartLine])).toEqual([
    ["inner", 2, 4],
    ["target", 1, 9],
  ])
})

test("two callers on one line retain distinct edges", async () => {
  const text = "function a(){parseTask()} function b(){parseTask()}"
  const path = "src/use.ts"
  const result = await buildCallerGraph({
    targets: [symbol()],
    files: [
      { path: "src/task.ts", text: "export function parseTask() {}" },
      { path, text: "import {parseTask} from './task'\n" + text },
    ],
    headSymbols: ["a", "b"].map((name, i) => ({
      ...symbol({ path, id: name, name, qualifiedName: name, startLine: 2, endLine: 2 }),
      startCol: i * 26,
      endCol: i * 26 + 25,
    })),
  })
  expect(result.relations.map((e) => e.callerName)).toEqual(["a", "b"])
  expect(new Set(result.relations.map((e) => e.id)).size).toBe(2)
})

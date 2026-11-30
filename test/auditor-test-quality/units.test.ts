import { expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ScopedSourceFiles, withRuntime } from "../../src/audit/test-quality/instrumentation.ts"
import {
  failedTests,
  matrixRows,
  redundancyCandidates,
} from "../../src/audit/test-quality/kill-matrix.ts"
import { selectTestCheck } from "../../src/audit/test-quality/run.ts"
import { isTestFile, staticReach } from "../../src/audit/test-quality/static-reach.ts"
import { collectTools } from "../tool-inventory.ts"

test("failing test names come from Bun, Vitest, Node and TAP output, not from passes", () => {
  const output = [
    "\u001b[31m(fail)\u001b[0m grp > big [0.10ms]",
    "(pass) grp > small [0.01ms]",
    " × src/a.test.ts > edge 3ms",
    " ✖ node edge (1.2ms)",
    "not ok 4 - tap edge",
    "ok 5 - tap pass",
  ].join("\n")
  expect(failedTests(output)).toEqual([
    "grp > big",
    "node edge",
    "src/a.test.ts > edge",
    "tap edge",
  ])
  expect(failedTests("(pass) only\n 1 pass")).toEqual([])
})

test("redundancy keeps one of two equal tests and names a strict subset", () => {
  const killed = [
    { mutantID: "m1", tests: ["a", "b", "c"] },
    { mutantID: "m2", tests: ["a", "b"] },
    { mutantID: "m3", tests: ["d"] },
  ]
  expect(redundancyCandidates(killed)).toEqual([
    { test: "b", subsumedBy: "a", kills: ["m1", "m2"] },
    { test: "c", subsumedBy: "a", kills: ["m1"] },
  ])
  expect(matrixRows(killed).map((row) => row.test)).toEqual(["a", "b", "c", "d"])
})

test("the runtime follows Fallow's prelude; text without a prelude is refused", () => {
  const prelude =
    "function __fallow_m_a(id) { const m = globalThis.__fallowMutation; return m ? m.a(id) : false; } function __fallow_m_c(id) { const m = globalThis.__fallowMutation; if (m) m.c(id); }"
  const code = withRuntime(`// @ts-nocheck\n${prelude}\nexport const x = 1\n`)!
  expect(code.indexOf("__fallowMutation ??=")).toBeGreaterThan(
    code.indexOf("function __fallow_m_c"),
  )
  expect(code).toContain("LAZERS_FALLOW_MUTANT")
  expect(withRuntime("export const x = 1")).toBeUndefined()
})

test("source writes stay inside the worktree and restore the original bytes", async () => {
  const root = mkdtempSync(join(tmpdir(), "lazers-scoped-"))
  const outside = mkdtempSync(join(tmpdir(), "lazers-outside-"))
  mkdirSync(join(root, "src"))
  writeFileSync(join(root, "src/a.ts"), "original")
  writeFileSync(join(outside, "secret.ts"), "secret")
  symlinkSync(join(outside, "secret.ts"), join(root, "src/link.ts"))
  const files = await ScopedSourceFiles.open(root)
  await expect(files.write("../escape.ts", "x")).rejects.toThrow()
  await expect(files.write(join(outside, "secret.ts"), "x")).rejects.toThrow(/absolute/)
  await expect(files.write("src/link.ts", "x")).rejects.toThrow(/outside/)
  await expect(files.write("src/new.ts", "x")).rejects.toThrow(/missing/)
  await files.write("src/a.ts", "mutated")
  expect(readFileSync(join(root, "src/a.ts"), "utf8")).toBe("mutated")
  expect(await files.restore()).toEqual([])
  expect(readFileSync(join(root, "src/a.ts"), "utf8")).toBe("original")
  expect(readFileSync(join(outside, "secret.ts"), "utf8")).toBe("secret")
})

test("static reach reads relative imports of test files only", async () => {
  const root = mkdtempSync(join(tmpdir(), "lazers-reach-"))
  mkdirSync(join(root, "src"))
  mkdirSync(join(root, "test"))
  writeFileSync(join(root, "src/a.test.ts"), 'import { a } from "./a.ts"')
  writeFileSync(join(root, "test/b.ts"), 'const b = await import("../src/b")')
  writeFileSync(join(root, "src/c.ts"), 'import { a } from "./a.ts"')
  const reach = await staticReach(
    root,
    ["src/a.test.ts", "test/b.ts", "src/c.ts"],
    ["src/a.ts", "src/b.ts", "src/d.ts"],
  )
  expect(Object.fromEntries(reach)).toEqual({
    "src/a.ts": ["src/a.test.ts"],
    "src/b.ts": ["test/b.ts"],
    "src/d.ts": [],
  })
  expect(isTestFile("src/c.ts")).toBe(false)
})

test("the test command is a named or the single test-named profile entry", () => {
  const verify = [
    { id: "quality", command: "bun run verify" },
    { id: "tests", command: "bun test" },
  ]
  expect(selectTestCheck({ verify }, undefined).command).toBe("bun test")
  expect(selectTestCheck({ verify }, "quality").command).toBe("bun run verify")
  expect(() => selectTestCheck({ verify }, "missing")).toThrow(/missing/)
  expect(() =>
    selectTestCheck({ verify: [...verify, { id: "unit-tests", command: "x" }] }, undefined),
  ).toThrow(/checkID/)
})

test("lz-test-quality is registered with the audit tools", async () => {
  const tools = await collectTools()
  const tool = tools.get("lz-test-quality")
  expect(tool?.options?.permission).toBe("lz-test-quality")
  expect(tool?.description).toContain("passing baseline")
})

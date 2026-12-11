import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { git } from "../runner/artifacts.ts"
import { TaskRepository } from "../storage.ts"
import {
  buildRepoMap,
  deriveSourceDefinition,
  mapInventory,
  scanExports,
  sourceFiles,
  taskRepoMap,
} from "./repo-map.ts"
import {
  MAP_BUDGET_TOKENS,
  buildMapSeed,
  mapLine,
  rankByTask,
  rankByUsage,
  type MapEntry,
} from "./repo-map-ranking.ts"
import {
  currentRepoMap,
  currentRepoMapSource,
  currentSourceFiles,
  currentTaskRepoMap,
  repoMapBlock,
} from "./repo-map-store.ts"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const clean of cleanup.splice(0)) clean()
})

function tree(files: Record<string, string>, options: { git?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "lazers-repo-map-"))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  if (options.git !== false) {
    git(root, ["init", "--initial-branch=main"])
    git(root, ["add", "-A"])
  }
  return root
}

const line = (source: string) => mapLine("f.ts", scanExports(source))

test("declarations group by kind, in source order, with overloads and modifiers", () => {
  expect(
    line(`
export function b() {}
export async function a() {}
export function* gen() {}
export function b(x: number): void
export abstract class C {}
export class D {}
export declare const ambient: number
export interface I {}
export type T = 1
export enum E { A }
export const enum CE { A }
export namespace N { export const hidden = 1 }
export const x = 1, y = 2
export let z = 3
`),
  ).toBe("f.ts: fn b a gen; class C D; type I T E CE N; const ambient x y z")
})

test("re-exports, export star, default, and type-only forms", () => {
  expect(
    line(`
export * from "./a"
export * as ns from "./b"
export type * from "./types"
export { r, s as t } from "./m"
export type { U, V as W } from "./m"
export default function main() {}
`),
  ).toBe("f.ts: type U W; re *./a ns *./types r t; default")
})

test("local export lists take the kind of the local declaration", () => {
  expect(
    line(`
import { imported } from "./x"
function fn() {}
class Cls {}
interface Iface {}
const value = 1
const arrow = (a: number) => a
export { fn, Cls, Iface, value, arrow as renamed, imported, type Iface as Alias }
`),
  ).toBe("f.ts: fn fn renamed; class Cls; type Iface Alias; const value; re imported")
})

test("function-valued constants count as functions; destructuring binds every name", () => {
  expect(
    line(`
export const a = async (x) => x
export const b = function () {}
export const c: Fn = (x) => x
export const d = useThing(() => 1)
export const e = x => x
export const { p, q: renamed, r = foo, ...rest } = source
export const [h, i] = pair
export const call = make<A, B>(1), after = 2
`),
  ).toBe("f.ts: fn a b c e; const d p renamed r rest h i call after")
})

test("strings, comments, templates and regular expressions never produce exports", () => {
  expect(
    line(`
// export const comment = 1
/* export const block = 1 */
const s = "export const string = 1"
const t = \`export const \${a} = \${ \`nested {\` }\`
const re = /export const regex = 1/g
class K { export = 1; method() { return { export: 2 } } }
export const real = 1
`),
  ).toBe("f.ts: const real")
})

test("TSX with apostrophes and braces in markup still finds later exports", () => {
  expect(
    line(`
export function Panel() {
  return <div title="it's">don't {"x"} {{ a: 1 }.a}</div>
}
export const Other = () => <b>{"}"}</b>
export type Props = { a: string }
`),
  ).toBe("f.ts: fn Panel Other; type Props")
})

test("a file with no exports is its bare path", () => {
  expect(line("const x = 1\nconsole.log(x)\n")).toBe("f.ts")
})

const fixture = {
  "src/index.ts":
    'export * from "./a"\nexport { b, c as d } from "./b"\nexport default function main() {}\n',
  "src/a.ts":
    "export function run() {}\nexport class Box {}\nexport type Opts = {}\nexport const LIMIT = 1\n",
  "src/b.ts": "export const b = 1\nexport const c = 2\n",
  "src/ui/panel.tsx": "export function Panel() {\n  return <div>it's</div>\n}\n",
  "src/empty.ts": "const x = 1\nconsole.log(x)\n",
  "src/a.test.ts": "export const testOnly = 1\n",
  "src/ui/panel.test.tsx": "export const testOnly = 1\n",
  "src/fixtures/data.ts": "export const fixtureOnly = 1\n",
  "src/seed.fixture.ts": "export const fixtureOnly = 1\n",
  "src/types.d.ts": "export type Declared = 1\n",
  "src/generated/g.ts": "export const generated = 1\n",
  "vendor/lib/x.ts": "export const vendored = 1\n",
  "docs/guide.md": "# Guide\nexport const notCode = 1\n",
  ".fallowrc.json": JSON.stringify({ ignorePatterns: ["src/generated/**"] }),
}

test("the derived default keeps the project's own source, minus tests, fixtures, declarations, vendor and ignored folders", async () => {
  const root = tree(fixture)
  const definition = await deriveSourceDefinition(root)
  expect(definition.include).toEqual(["src/**/*.ts", "src/**/*.tsx"])
  expect(await sourceFiles(root, definition)).toEqual([
    "src/a.ts",
    "src/b.ts",
    "src/empty.ts",
    "src/index.ts",
    "src/ui/panel.tsx",
  ])
})

test("the map lists folders by name and source files with exports; documentation appears only as a folder", async () => {
  const root = tree(fixture)
  const map = await buildRepoMap(root, await deriveSourceDefinition(root))
  expect(map.text)
    .toBe(`Repository map: source files ranked by usage, one line each — path, then exported names in source order.
Kinds: fn function, class, type type/interface/enum, const, re re-export (*module is export *), default.

Folders (parentheses: source files directly inside):
./
  docs/
  src/ (4)
    ui/ (1)
  vendor/

Source files:
src/a.ts: fn run; class Box; type Opts; const LIMIT
src/b.ts: const b c
src/empty.ts
src/index.ts: re *./a b d; default
src/ui/panel.tsx: fn Panel
`)
  expect(map.files).toBe(5)
  expect(map.names).toBe(11)
  expect(map.omitted).toBe(0)
  expect(map.tokens).toBeGreaterThan(50)
  expect(map.tokens).toBeLessThanOrEqual(MAP_BUDGET_TOKENS)
  expect(map.text).not.toContain("notCode")
  expect(map.text).not.toContain("vendored")
  expect(map.text).not.toContain("generated")
})

test("the same tree yields identical bytes on every run and in another checkout", async () => {
  const one = tree(fixture)
  const two = tree(fixture)
  const first = await buildRepoMap(one, await deriveSourceDefinition(one))
  const again = await buildRepoMap(one, await deriveSourceDefinition(one))
  const other = await buildRepoMap(two, await deriveSourceDefinition(two))
  expect(again.text).toBe(first.text)
  expect(again.hash).toBe(first.hash)
  expect(other.hash).toBe(first.hash)
  expect(first.hash).toMatch(/^[0-9a-f]{64}$/)
})

test("a large map is bounded: the tree stays whole, entries stop at the budget, omissions counted", async () => {
  const files: Record<string, string> = {}
  for (let n = 0; n < 300; n++) {
    const names = Array.from({ length: 25 }, (_, k) => `v${n}_${k}`).join(", ")
    files[`src/m${String(n).padStart(3, "0")}.ts`] = `export const ${names} = 0\n`
  }
  const root = tree(files)
  const map = await buildRepoMap(root, await deriveSourceDefinition(root))
  expect(map.files).toBe(300)
  expect(map.omitted).toBeGreaterThan(0)
  expect(map.text).toContain(`Omitted ${map.omitted} of 300 source files`)
  expect(map.text).toContain("Folders (parentheses: source files directly inside):")
  expect(map.text).toContain("src/m000.ts: const")
  expect(map.tokens).toBeLessThanOrEqual(MAP_BUDGET_TOKENS)
  // Every listed entry is exactly one line.
  const listed = map.text.split("\n").filter((line) => line.startsWith("src/"))
  expect(listed.length).toBe(300 - map.omitted)
})

const entry = (path: string, importedBy = 0): MapEntry => ({ path, exports: [], importedBy })

test("task ranking puts scope roots and objective terms above unrelated high-usage files", () => {
  const entries = [
    entry("src/alpha/alpha.ts"),
    entry("src/beta/hub.ts", 50),
    entry("src/beta/other.ts", 5),
  ]
  const seed = buildMapSeed({
    objective: "Fix the alpha widget",
    assertions: ["The alpha widget renders"],
    patterns: ["src/alpha/**"],
  })
  expect(rankByTask(entries, seed).map((e) => e.path)).toEqual([
    "src/alpha/alpha.ts",
    "src/beta/hub.ts",
    "src/beta/other.ts",
  ])
  // The unseeded order is usage-only: hub.ts leads it. The task order is led by the scope
  // root even though hub.ts is imported far more.
  expect(rankByUsage(entries).map((e) => e.path)).toEqual([
    "src/beta/hub.ts",
    "src/beta/other.ts",
    "src/alpha/alpha.ts",
  ])
})

test("two tasks with disjoint scopes rank differently, each deterministic for its task", () => {
  const entries = [entry("src/context/repo-map.ts"), entry("src/planning/checks.ts")]
  const mapSeed = buildMapSeed({
    objective: "Rank the repository map",
    assertions: [],
    patterns: ["src/context/**"],
  })
  const checkSeed = buildMapSeed({
    objective: "Validate the planning paths",
    assertions: [],
    patterns: ["src/planning/**"],
  })
  expect(rankByTask(entries, mapSeed).map((e) => e.path)).toEqual([
    "src/context/repo-map.ts",
    "src/planning/checks.ts",
  ])
  expect(rankByTask(entries, checkSeed).map((e) => e.path)).toEqual([
    "src/planning/checks.ts",
    "src/context/repo-map.ts",
  ])
  expect(rankByTask(entries, mapSeed)).toEqual(rankByTask(entries, mapSeed))
})

test("the inventory is computed once per repo revision and the task map is deterministic", async () => {
  const root = tree(fixture)
  const definition = await deriveSourceDefinition(root)
  const first = await mapInventory(root, definition)
  const second = await mapInventory(root, definition)
  expect(second).toBe(first)
  writeFileSync(join(root, "src", "a.ts"), "export const changed = 1\n")
  const third = await mapInventory(root, definition)
  expect(third).not.toBe(first)
  expect(third.entries.find((e) => e.path === "src/a.ts")!.exports).toEqual([
    { kind: "const", name: "changed" },
  ])
  const seed = buildMapSeed({ objective: "Keep the map", assertions: [], patterns: ["src/**"] })
  const one = await taskRepoMap(third, seed)
  const again = await taskRepoMap(third, seed)
  expect(again.text).toBe(one.text)
  expect(again.hash).toBe(one.hash)
})

test("the task-ranked map seeds from the task and differs from the usage-ranked map", async () => {
  const root = tree(fixture)
  const repository = new TaskRepository(join(root, "tasks.sqlite"), root)
  cleanup.push(() => repository.close())
  const usage = await currentRepoMap(repository, root)
  const seed = buildMapSeed({
    objective: "The panel component",
    assertions: ["The panel renders"],
    patterns: ["src/ui/**"],
  })
  const task = await currentTaskRepoMap(repository, root, seed)
  const order = (text: string) =>
    text
      .split("\n")
      .filter((line) => line.startsWith("src/"))
      .map((line) => line.split(":")[0]!)
  expect(order(task.text)[0]).toBe("src/ui/panel.tsx")
  expect(order(usage.text)[0]).toBe("src/a.ts")
  expect(task.text).not.toBe(usage.text)
})

test("the map block states the starting point and names the search tool, in both forms", () => {
  const map = { text: "map", hash: "h", tokens: 1, files: 1, names: 0, omitted: 0 }
  for (const asOf of ["task start", "session start"] as const) {
    const block = repoMapBlock(map, asOf)
    expect(block).toContain(`Names files and exports as of ${asOf};`)
    expect(block).toContain("The map is a starting point")
    expect(block).toContain("Verify with lz-source-search before editing")
  }
})

test("untracked source in the checkout appears; a checkout that is not a git repository still maps", async () => {
  const root = tree(fixture)
  writeFileSync(join(root, "src", "fresh.ts"), "export const fresh = 1\n")
  expect((await buildRepoMap(root, await deriveSourceDefinition(root))).text).toContain(
    "src/fresh.ts: const fresh",
  )
  const plain = tree(
    { "src/a.ts": "export const a = 1\n", "node_modules/x/y.ts": "export const dep = 1\n" },
    { git: false },
  )
  const map = await buildRepoMap(plain, await deriveSourceDefinition(plain))
  expect(map.files).toBe(1)
  expect(map.text).toContain("src/a.ts: const a")
})

test("without a top-level src the nested src folders, else the non-tooling folders, are the source", async () => {
  const monorepo = tree({
    "packages/a/src/x.ts": "export const x = 1\n",
    "packages/b/src/y.ts": "export const y = 1\n",
    "scripts/build.ts": "export const build = 1\n",
  })
  expect((await deriveSourceDefinition(monorepo)).include).toEqual([
    "packages/a/src/**/*.ts",
    "packages/a/src/**/*.tsx",
    "packages/b/src/**/*.ts",
    "packages/b/src/**/*.tsx",
  ])
  const flat = tree({
    "lib/x.ts": "export const x = 1\n",
    "scripts/build.ts": "export const build = 1\n",
  })
  expect((await deriveSourceDefinition(flat)).include).toEqual(["lib/**/*.ts", "lib/**/*.tsx"])
})

/** The stored source filter is written by SQL here: nothing in production writes it any more. */
function seedSource(
  repository: TaskRepository,
  directory: string,
  definition: { include: string[]; exclude: string[] } | undefined,
) {
  repository.atomic((db) => {
    db.query("DELETE FROM repo_map_sources WHERE project_directory=?").run(directory)
    if (definition)
      db.query("INSERT INTO repo_map_sources VALUES(?,?,?,?)").run(
        directory,
        JSON.stringify(definition.include),
        JSON.stringify(definition.exclude),
        1,
      )
  })
}

test("a stored per-project source definition replaces the derived default", async () => {
  const root = tree(fixture)
  const repository = new TaskRepository(join(root, "tasks.sqlite"), root)
  cleanup.push(() => repository.close())
  const derived = await currentRepoMap(repository, root)
  expect(derived.text).toContain("src/index.ts")
  seedSource(repository, root, { include: ["src/ui/**/*.tsx"], exclude: ["**/*.test.tsx"] })
  const stored = await currentRepoMap(repository, root)
  expect(stored.files).toBe(1)
  expect(stored.text).toContain("src/ui/panel.tsx: fn Panel")
  expect(stored.text).not.toContain("src/index.ts")
  seedSource(repository, root, undefined)
  expect((await currentRepoMap(repository, root)).hash).toBe(derived.hash)
})

// --- an active profile's source ---

test("map, retrieval and Builder provenance use the canonical project's stored filter", async () => {
  const project = tree(fixture)
  const checkout = tree(fixture)
  const repository = new TaskRepository(join(project, "tasks.sqlite"), project)
  cleanup.push(() => repository.close())
  const definition = { include: ["src/ui/**/*.tsx"], exclude: ["**/*.test.tsx"] }
  seedSource(repository, project, definition)
  seedSource(repository, checkout, { include: ["src/index.ts"], exclude: [] })
  expect(await currentRepoMapSource(repository, checkout, project)).toEqual({
    source: definition,
    origin: "stored",
  })
  expect((await currentSourceFiles(repository, checkout, project)).files).toEqual([
    "src/ui/panel.tsx",
  ])
  const map = await currentRepoMap(repository, checkout, project)
  expect(map.text).toContain("src/ui/panel.tsx: fn Panel")
  expect(map.text).not.toContain("src/index.ts")
})

async function profiled(
  files: Record<string, string>,
  source: { include: string[]; exclude?: string[] },
) {
  const { registerProject, resetProjectAliasCache } = await import("../project-key.ts")
  const { parseProfile } = await import("../projects/profile.ts")
  const { activateRevision } = await import("../projects/profile-store.ts")
  const root = realpathSync(tree(files))
  Bun.spawnSync(["git", "-C", root, "remote", "add", "origin", "git@h.com:a/map.git"])
  const repository = new TaskRepository(join(root, "tasks.sqlite"), root)
  cleanup.push(() => {
    resetProjectAliasCache()
    repository.close()
  })
  const { key } = await registerProject(repository, { directory: root, opencodeProjectID: "p" })
  const parsed = parseProfile({
    verify: [{ id: "t", command: "true" }],
    audit: "off",
    source: { exclude: [], ...source },
  })
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues))
  const activate = () =>
    activateRevision(repository, {
      projectKey: key,
      profile: parsed.profile,
      author: { kind: "owner" },
      reason: "t",
      proofs: [],
    })
  return { root, repository, activate }
}

test("a profile's source selects files of any language; exports are read for TypeScript only", async () => {
  const f = await profiled(
    {
      "src/lib.rs": "pub fn add() {}\n",
      "src/index.ts": "export const a = 1\n",
      "README.md": "# hi\n",
    },
    { include: ["src/**/*.rs", "src/**/*.ts"] },
  )
  f.activate()
  const map = await currentRepoMap(f.repository, f.root)
  expect(map.files).toBe(2)
  expect(map.text).toContain("src/index.ts: const a")
  const rustLine = map.text.split("\n").find((l) => l.startsWith("src/lib.rs"))
  expect(rustLine).toBe("src/lib.rs")
  expect(map.text).not.toContain("README.md:")
})

test("a profile source equal to the derived default builds the identical map", async () => {
  const files = {
    "src/index.ts": "export const a = 1\n",
    "src/ui/panel.tsx": "export function P() {}\n",
  }
  const f = await profiled(files, { include: ["src/**/*.ts", "src/**/*.tsx"] })
  const derived = await currentRepoMap(f.repository, f.root)
  f.activate()
  expect((await currentRepoMap(f.repository, f.root)).hash).toBe(derived.hash)
})

test("before a profile is active the derived default applies; the map follows the profile once it is", async () => {
  const f = await profiled(fixture, {
    include: ["src/ui/**/*.tsx"],
    exclude: ["**/*.test.tsx"],
  })
  const before = await currentRepoMap(f.repository, f.root)
  expect(before.files).toBeGreaterThan(1)
  f.activate()
  expect((await currentRepoMap(f.repository, f.root)).files).toBe(1)
})

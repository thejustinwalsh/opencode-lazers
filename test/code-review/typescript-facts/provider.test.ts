import { expect, test } from "bun:test"
import {
  analyzeTypeScriptSurfaceComparison,
  TYPESCRIPT_SURFACE_TOOL,
  type TypeScriptSurfaceReader,
  type TypeScriptSurfaceInventory,
  type TypeScriptSurfaceSide,
} from "../../../src/code-review/providers/typescript/index.ts"

type FixtureFiles = Record<string, string>

function reader(
  base: FixtureFiles,
  head: FixtureFiles,
  options: { complete?: { base?: boolean; head?: boolean }; missing?: string[] } = {},
): TypeScriptSurfaceReader {
  const sides = { base, head }
  const comparisonID = "comparison-typescript-syntax"
  return {
    async readComparison() {
      return {
        comparisonID,
        baseRevision: "base-revision",
        headRevision: "head-revision",
      }
    },
    async readInventory(id, side) {
      const files = Object.keys(sides[side]).map((path) => ({
        path,
        kind: path.endsWith("package.json") ? ("package" as const) : ("source" as const),
      }))
      return {
        comparisonID: id,
        side,
        revision: side === "base" ? "base-revision" : "head-revision",
        files,
        complete: options.complete?.[side] ?? true,
      }
    },
    async readText(id, side, path) {
      if (options.missing?.includes(`${side}:${path}`)) return undefined
      const text = sides[side][path]
      return text === undefined
        ? undefined
        : {
            comparisonID: id,
            side,
            revision: side === "base" ? "base-revision" : "head-revision",
            path,
            text,
          }
    },
  }
}

const packageBase = JSON.stringify({
  name: "@fixture/demo",
  exports: {
    ".": "./src/index.ts",
    "./legacy": "./src/legacy.ts",
  },
})

test("Tree-sitter facts pin syntax-shape changes, named re-exports and removed package entries", async () => {
  const base = {
    "packages/demo/package.json": packageBase,
    "packages/demo/src/index.ts": [
      "export function compute(input: number): number {",
      "  return input + 1",
      "}",
      'export { legacy } from "./legacy"',
      "",
    ].join("\n"),
    "packages/demo/src/legacy.ts": "export function legacy(): string { return 'old' }\n",
  }
  const head = {
    "packages/demo/package.json": JSON.stringify({
      name: "@fixture/demo",
      exports: { ".": "./src/index.ts" },
    }),
    "packages/demo/src/index.ts": [
      "export function compute(input: string): string {",
      "  return input",
      "}",
      "",
    ].join("\n"),
    "packages/demo/src/legacy.ts": "export function legacy(): string { return 'old' }\n",
  }
  const result = await analyzeTypeScriptSurfaceComparison(reader(base, head))

  expect(result.status).toBe("partial")
  expect(result.tool).toEqual(TYPESCRIPT_SURFACE_TOOL)
  expect(result.coverage.grammars).toContain("typescript:tree-sitter-typescript@0.23.2")
  expect(result.coverage.gaps).toContainEqual(
    expect.objectContaining({
      code: "signature-not-represented",
      side: "base",
      entry: ".",
    }),
  )
  expect(result.exports).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        change: "declaration-shape-changed",
        rule: "tree-sitter-declaration-shape",
        provenance: "tree-sitter",
        packageName: "@fixture/demo",
        entry: ".",
        name: "compute",
        pin: expect.objectContaining({
          side: "head",
          path: "packages/demo/src/index.ts",
          range: expect.objectContaining({ startLine: 1 }),
        }),
        related: expect.arrayContaining([
          expect.objectContaining({ side: "base", path: "packages/demo/src/index.ts" }),
        ]),
      }),
      expect.objectContaining({
        change: "export-removed",
        provenance: "tree-sitter",
        name: "legacy",
        pin: expect.objectContaining({ side: "base", path: "packages/demo/src/index.ts" }),
      }),
      expect.objectContaining({
        change: "entry-removed",
        provenance: "package-manifest",
        entry: "./legacy",
        pin: expect.objectContaining({ side: "base", path: "packages/demo/package.json" }),
      }),
    ]),
  )
  expect("callers" in result).toBe(false)
  expect("diagnostics" in result).toBe(false)
  expect(JSON.stringify(result)).not.toContain("input: number")
})

test("added package subpaths and syntax exports are pinned to their captured entries", async () => {
  const base = {
    "packages/demo/package.json": JSON.stringify({
      name: "@fixture/demo",
      exports: { ".": "./src/index.ts" },
    }),
    "packages/demo/src/index.ts": "export function stable(): void {}\n",
    "packages/demo/src/tools.ts": "export const added = 1\n",
  }
  const head = {
    "packages/demo/package.json": JSON.stringify({
      name: "@fixture/demo",
      exports: {
        ".": "./src/index.ts",
        "./tools": "./src/tools.ts",
      },
    }),
    "packages/demo/src/index.ts": "export function stable(): void {}\n",
    "packages/demo/src/tools.ts": "export const added = 1\n",
  }
  const result = await analyzeTypeScriptSurfaceComparison(reader(base, head))

  expect(result.status).toBe("complete")
  expect(result.exports).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        change: "entry-added",
        rule: "package-entry",
        provenance: "package-manifest",
        entry: "./tools",
        pin: expect.objectContaining({
          side: "head",
          path: "packages/demo/package.json",
          range: expect.any(Object),
        }),
      }),
      expect.objectContaining({
        change: "export-added",
        rule: "tree-sitter-export-name",
        provenance: "tree-sitter",
        entry: "./tools",
        name: "added",
        pin: expect.objectContaining({
          side: "head",
          path: "packages/demo/src/tools.ts",
        }),
      }),
    ]),
  )
})

test("default declarations use the exported default name rather than their local identifier", async () => {
  const manifest = JSON.stringify({
    name: "@fixture/demo",
    exports: { ".": "./src/index.ts" },
  })
  const result = await analyzeTypeScriptSurfaceComparison(
    reader(
      {
        "packages/demo/package.json": manifest,
        "packages/demo/src/index.ts":
          "export default function internalName(input: number): number { return input }\n",
      },
      {
        "packages/demo/package.json": manifest,
        "packages/demo/src/index.ts":
          "export default function internalName(input: string): string { return input }\n",
      },
    ),
  )

  expect(result.exports).toEqual([
    expect.objectContaining({
      change: "declaration-shape-changed",
      name: "default",
      declarationKind: "function",
    }),
  ])
})

test("a same-path literal manifest proves a removal despite incomplete inventory", async () => {
  const base = {
    "packages/demo/package.json": packageBase,
    "packages/demo/src/index.ts": "export function stable(): void {}\n",
    "packages/demo/src/legacy.ts": "export function legacy(): void {}\n",
  }
  const head = {
    "packages/demo/package.json": JSON.stringify({
      name: "@fixture/demo",
      exports: { ".": "./src/index.ts" },
    }),
    "packages/demo/src/index.ts": "export function stable(): void {}\n",
  }
  const result = await analyzeTypeScriptSurfaceComparison(
    reader(base, head, { complete: { head: false } }),
  )

  expect(result.status).toBe("partial")
  expect(result.exports).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        change: "entry-removed",
        entry: "./legacy",
        pin: expect.objectContaining({ side: "base", path: "packages/demo/package.json" }),
      }),
      expect.objectContaining({
        change: "export-removed",
        entry: "./legacy",
        name: "legacy",
      }),
    ]),
  )
  expect(result.coverage.gaps).toContainEqual(
    expect.objectContaining({ code: "inventory-incomplete", side: "head" }),
  )
})

test("incomplete inventory cannot prove absence when the opposite manifest is missing", async () => {
  const base = { "src/index.ts": "export const stable = true\n" }
  const head = {
    "package.json": JSON.stringify({
      name: "fixture",
      exports: { ".": "./src/index.ts", "./extra": "./src/extra.ts" },
    }),
    "src/index.ts": "export const stable = true\n",
    "src/extra.ts": "export const extra = true\n",
  }
  const addition = await analyzeTypeScriptSurfaceComparison(
    reader(base, head, { complete: { base: false } }),
  )
  const removal = await analyzeTypeScriptSurfaceComparison(
    reader(head, base, { complete: { head: false } }),
  )

  for (const result of [addition, removal]) {
    expect(result.status).toBe("unavailable")
    expect(result.exports).toEqual([])
  }
})

test("incomplete inventory cannot match a package by name across manifest paths", async () => {
  const oldPackage = {
    "packages/old/package.json": JSON.stringify({
      name: "fixture",
      exports: { ".": "./src/index.ts" },
    }),
    "packages/old/src/index.ts": "export const stable = true\n",
  }
  const newPackage = {
    "packages/new/package.json": JSON.stringify({
      name: "fixture",
      exports: { ".": "./src/index.ts", "./extra": "./src/extra.ts" },
    }),
    "packages/new/src/index.ts": "export const stable = true\n",
    "packages/new/src/extra.ts": "export const extra = true\n",
  }
  const addition = await analyzeTypeScriptSurfaceComparison(
    reader(oldPackage, newPackage, { complete: { base: false } }),
  )
  const removal = await analyzeTypeScriptSurfaceComparison(
    reader(newPackage, oldPackage, { complete: { head: false } }),
  )

  for (const result of [addition, removal]) {
    expect(result.status).toBe("unavailable")
    expect(result.exports).toEqual([])
  }
})

test("an applicable wildcard keeps one-sided literal entries ambiguous", async () => {
  const base = {
    "package.json": JSON.stringify({
      name: "fixture",
      exports: { ".": "./src/index.ts", "./*": "./src/*.ts" },
    }),
    "src/index.ts": "export const stable = true\n",
    "src/tools.ts": "export const tools = true\n",
  }
  const head = {
    "package.json": JSON.stringify({
      name: "fixture",
      exports: {
        ".": "./src/index.ts",
        "./*": "./src/*.ts",
        "./tools": "./src/tools.ts",
      },
    }),
    "src/index.ts": "export const stable = true\n",
    "src/tools.ts": "export const tools = true\n",
  }
  const result = await analyzeTypeScriptSurfaceComparison(
    reader(base, head, { complete: { base: false } }),
  )
  const reverse = await analyzeTypeScriptSurfaceComparison(
    reader(head, base, { complete: { head: false } }),
  )

  expect(result.status).toBe("partial")
  expect(result.exports).toEqual([])
  expect(reverse.status).toBe("partial")
  expect(reverse.exports).toEqual([])
})

test("malformed inventory records produce an input gap rather than API removals", async () => {
  const files = {
    "packages/demo/package.json": packageBase,
    "packages/demo/src/index.ts": "export function stable(): void {}\n",
  }
  const capture = reader(files, files)
  const result = await analyzeTypeScriptSurfaceComparison({
    ...capture,
    async readInventory(id, side, signal) {
      const inventory = await capture.readInventory(id, side, signal)
      if (side === "base") return { ...inventory, omittedFiles: -1 } as TypeScriptSurfaceInventory
      return {
        ...inventory,
        files: [{ path: 7, kind: "source" }],
      } as unknown as TypeScriptSurfaceInventory
    },
  })

  expect(result.exports).toEqual([])
  expect(result.coverage.gaps).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ code: "input-mismatch", side: "base" }),
      expect.objectContaining({ code: "input-mismatch", side: "head" }),
    ]),
  )
})

test("unresolved entry source reports coverage instead of removing all its exports", async () => {
  const base = {
    "packages/demo/package.json": packageBase,
    "packages/demo/src/index.ts": "export function stable(): void {}\n",
  }
  const head = {
    "packages/demo/package.json": JSON.stringify({
      name: "@fixture/demo",
      exports: { ".": "./src/index.ts" },
    }),
    "packages/demo/src/index.ts": "export function stable(): void {}\n",
  }
  const result = await analyzeTypeScriptSurfaceComparison(
    reader(base, head, {
      missing: ["base:packages/demo/src/legacy.ts"],
    }),
  )

  expect(result.exports).toEqual([])
  expect(result.coverage.gaps).toContainEqual(
    expect.objectContaining({
      code: "entry-unresolved",
      side: "base",
      entry: "./legacy",
    }),
  )
})

test("an unreadable chosen target does not fall through to another source", async () => {
  const files = {
    "package.json": JSON.stringify({ name: "fixture", exports: "./index" }),
    "index.ts": "export const actual = 1;\n",
    "index.js": "export const fallback = 1;\n",
  }
  const result = await analyzeTypeScriptSurfaceComparison(
    reader(files, files, { missing: ["head:index.ts"] }),
  )
  expect(result.status).toBe("unavailable")
  expect(result.exports).toEqual([])
  expect(result.coverage.gaps).toContainEqual({
    code: "syntax-unavailable",
    path: "index.ts",
    side: "head",
    entry: ".",
  })
})

test("star re-exports remain explicit coverage gaps rather than guessed export names", async () => {
  const source = 'export * from "./library"\n'
  const files = {
    "packages/demo/package.json": JSON.stringify({
      name: "@fixture/demo",
      exports: { ".": "./src/index.ts" },
    }),
    "packages/demo/src/index.ts": source,
    "packages/demo/src/library.ts": "export function hiddenFromSurface(): void {}\n",
  }
  const result = await analyzeTypeScriptSurfaceComparison(reader(files, files))

  expect(result.status).toBe("partial")
  expect(result.exports).toEqual([])
  expect(result.coverage.gaps).toContainEqual(
    expect.objectContaining({
      code: "star-reexport-unresolved",
      path: "packages/demo/src/index.ts",
      entry: ".",
    }),
  )
})

test("abort before a pinned read settles the analysis without returning partial facts", async () => {
  const controller = new AbortController()
  const capture = reader(
    {
      "packages/demo/package.json": JSON.stringify({
        name: "@fixture/demo",
        exports: { ".": "./src/index.ts" },
      }),
      "packages/demo/src/index.ts": "export function stable(): void {}\n",
    },
    {
      "packages/demo/package.json": JSON.stringify({
        name: "@fixture/demo",
        exports: { ".": "./src/index.ts" },
      }),
      "packages/demo/src/index.ts": "export function stable(): void {}\n",
    },
  )
  const pending = analyzeTypeScriptSurfaceComparison(
    {
      ...capture,
      async readComparison(signal) {
        controller.abort()
        signal.throwIfAborted()
        return undefined
      },
    },
    { signal: controller.signal },
  )

  await expect(pending).rejects.toMatchObject({ name: "AbortError" })
})

test("abort during bundled Tree-sitter parsing terminates the owned worker", async () => {
  const controller = new AbortController()
  const files = {
    "packages/demo/package.json": JSON.stringify({
      name: "@fixture/demo",
      exports: { ".": "./src/index.ts" },
    }),
    "packages/demo/src/index.ts": `export function stable(): void {}\n/*${"x".repeat(900_000)}*/\n`,
  }
  const capture = reader(files, files)
  const pending = analyzeTypeScriptSurfaceComparison(
    {
      ...capture,
      async readText(id, side, path, signal) {
        const result = await capture.readText(id, side, path, signal)
        if (side === "head" && path.endsWith("index.ts")) setTimeout(() => controller.abort(), 0)
        return result
      },
    },
    { signal: controller.signal },
  )

  await expect(pending).rejects.toMatchObject({ name: "AbortError" })
})

test("reader receives explicit comparison side and revision pins", async () => {
  const requests: Array<[string, TypeScriptSurfaceSide, string]> = []
  const input = reader(
    {
      "packages/demo/package.json": JSON.stringify({
        name: "@fixture/demo",
        exports: { ".": "./src/index.ts" },
      }),
      "packages/demo/src/index.ts": "export function stable(): void {}\n",
    },
    {
      "packages/demo/package.json": JSON.stringify({
        name: "@fixture/demo",
        exports: { ".": "./src/index.ts" },
      }),
      "packages/demo/src/index.ts": "export function stable(): void {}\n",
    },
  )
  await analyzeTypeScriptSurfaceComparison({
    ...input,
    async readText(id, side, path, signal) {
      requests.push([id, side, path])
      return input.readText(id, side, path, signal)
    },
  })
  expect(requests).toEqual(
    expect.arrayContaining([
      ["comparison-typescript-syntax", "base", "packages/demo/package.json"],
      ["comparison-typescript-syntax", "head", "packages/demo/src/index.ts"],
    ]),
  )
})

const simpleManifest = JSON.stringify({ name: "fixture", exports: "./index.ts" })

test("unsupported export binding syntax does not silently claim full coverage", async () => {
  const result = await analyzeTypeScriptSurfaceComparison(
    reader(
      {
        "package.json": simpleManifest,
        "index.ts": "export const a = 1, b = 2, { item } = { item: 1 };",
      },
      { "package.json": simpleManifest, "index.ts": "export const a = 1, b = 2;" },
    ),
  )
  expect(result.status).toBe("partial")
  expect(result.exports).toEqual([])
  expect(result.coverage.gaps).toEqual([
    { code: "export-syntax-unrepresented", side: "base", path: "index.ts", entry: "." },
  ])
})

test("changing declaration kind does not remove and re-add the same export name", async () => {
  const result = await analyzeTypeScriptSurfaceComparison(
    reader(
      { "package.json": simpleManifest, "index.ts": "export const item = 1;" },
      { "package.json": simpleManifest, "index.ts": "export function item() {}" },
    ),
  )
  expect(result.exports).toEqual([
    expect.objectContaining({
      change: "declaration-shape-changed",
      name: "item",
      declarationKind: "function",
      syntaxShape: {
        base: expect.stringMatching(/^[a-f0-9]{64}$/),
        head: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    }),
  ])
})

test("export names follow syntax ownership, not the first token on a line", async () => {
  const result = await analyzeTypeScriptSurfaceComparison(
    reader(
      {
        "package.json": simpleManifest,
        "index.ts": "export const visible = 1; const privateBinding = 2;\n",
      },
      {
        "package.json": simpleManifest,
        "index.ts": [
          "const privateBinding = 2; export const inline = 3;",
          "export const visible = 1,",
          "  multiline = 4;",
          "export { inline as alias,",
          "  multiline as otherAlias };",
          "",
        ].join("\n"),
      },
    ),
  )

  expect(result.exports.map(({ change, name }) => [change, name])).toEqual([
    ["export-added", "inline"],
    ["export-added", "multiline"],
    ["export-added", "alias"],
    ["export-added", "otherAlias"],
  ])
})

test("an invalid counterpart manifest does not remove all of a package's exports", async () => {
  const base = {
    "package.json": simpleManifest,
    "index.ts": "export const visible = 1;",
    "other/package.json": JSON.stringify({ name: "other", exports: "./index.ts" }),
    "other/index.ts": "export type Kept = string;",
  }
  const result = await analyzeTypeScriptSurfaceComparison(
    reader(base, {
      ...base,
      "package.json": '{"name":"fixture","exports":',
      "other/index.ts": "export type Kept = number;",
    }),
  )

  expect(result.status).toBe("partial")
  expect(result.coverage.gaps).toContainEqual({
    code: "manifest-invalid",
    side: "head",
    path: "package.json",
  })
  expect(result.coverage.base.parsedEntries).toBe(1)
  expect(result.coverage.head.parsedEntries).toBe(1)
  expect(result.exports).toEqual([
    expect.objectContaining({ change: "declaration-shape-changed", name: "Kept" }),
  ])
})

test("patterns and null blockers do not manufacture concrete package entries", async () => {
  const sources = {
    "lib/foo.ts": "export const foo = 1;",
    "lib/pre-bar.ts": "export const bar = 1;",
    "lib/index.ts": "export const root = 1;",
  }
  const result = await analyzeTypeScriptSurfaceComparison(
    reader(
      {
        ...sources,
        "package.json": JSON.stringify({ name: "fixture", exports: "./lib/index.ts" }),
      },
      {
        ...sources,
        "package.json": JSON.stringify({
          name: "fixture",
          exports: {
            ".": "./lib/index.ts",
            "./*": "./lib/*.ts",
            "./foo": null,
            "./prefix-*": "./lib/pre-*.ts",
          },
        }),
      },
    ),
  )

  expect(result.exports).toEqual([])
  expect(result.coverage.gaps).toEqual([
    { code: "entry-unresolved", side: "head", path: "package.json", entry: "./*" },
    { code: "entry-unresolved", side: "head", path: "package.json", entry: "./prefix-*" },
  ])
})

test("a foreign inventory cannot cause text reads or produce pins", async () => {
  const files = { "package.json": simpleManifest, "index.ts": "export const visible = 1;" }
  const capture = reader(files, files)
  const reads: TypeScriptSurfaceSide[] = []
  const result = await analyzeTypeScriptSurfaceComparison({
    ...capture,
    async readInventory(id, side, signal) {
      const inventory = await capture.readInventory(id, side, signal)
      return side === "head" ? { ...inventory, revision: "foreign" } : inventory
    },
    async readText(id, side, path, signal) {
      reads.push(side)
      return capture.readText(id, side, path, signal)
    },
  })

  expect(reads).toEqual(["base", "base"])
  expect(result.exports).toEqual([])
  expect(result.coverage.gaps).toEqual([{ code: "input-mismatch", side: "head" }])
})

test("an entry pins the actual exports key rather than a nested lookalike", async () => {
  const result = await analyzeTypeScriptSurfaceComparison(
    reader(
      { "package.json": simpleManifest, "index.ts": "export const visible = 1;" },
      {
        "package.json": [
          "{",
          '  "name": "fixture",',
          '  "metadata": { "./extra": "irrelevant" },',
          '  "exports": {',
          '    ".": "./index.ts", "./🌘": null, "./\\u0065xtra": "./extra.ts"',
          "  }",
          "}",
        ].join("\n"),
        "index.ts": "export const visible = 1;",
        "extra.ts": "export const extra = 2;",
      },
    ),
  )
  expect(result.exports[0]).toMatchObject({
    change: "entry-added",
    entry: "./extra",
    pin: { range: { startLine: 5, startCol: 37, endLine: 5, endCol: 51 } },
  })
})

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

test("incomplete input does not turn an omitted package entry into an API removal", async () => {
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

  expect(result.status).toBe("unavailable")
  expect(result.exports).toEqual([])
  expect(result.coverage.gaps).toContainEqual(
    expect.objectContaining({ code: "inventory-incomplete", side: "head" }),
  )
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

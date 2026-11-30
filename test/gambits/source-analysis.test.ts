import { describe, expect, test } from "bun:test"
import { importUses } from "../../src/gambits/source-analysis.ts"

describe("package import source analysis", () => {
  test("finds static package APIs without reading comments, templates, or regular expressions", () => {
    const source = [
      String.raw`const pattern = /import\s*\(['"]fake['"]\)/`,
      'const template = `import("hidden")`',
      '/* import { hidden } from "comment-only" */',
      'import React, { createSignal as signal } from "solid-js"',
      'export { onMount } from "solid-js"',
    ].join("\n")

    expect(importUses(source)).toEqual([
      {
        specifier: "solid-js",
        apis: ["createSignal", "default"],
        line: 4,
        dynamic: false,
      },
      {
        specifier: "solid-js",
        apis: ["onMount"],
        line: 5,
        dynamic: false,
      },
    ])
  })

  test("reports literal dynamic imports and unsupported CommonJS or variable forms", () => {
    const uses = importUses(
      [
        'await import("solid-js")',
        'require("solid-js")',
        "import(packageName)",
        "require(packageName)",
      ].join("\n"),
    )

    expect(uses).toEqual([
      {
        specifier: "solid-js",
        apis: [],
        line: 1,
        dynamic: true,
        unsupported: "literal dynamic import; runtime condition is not resolved",
      },
      {
        specifier: "solid-js",
        apis: [],
        line: 2,
        dynamic: true,
        unsupported: "CommonJS require import",
      },
      {
        specifier: "<dynamic>",
        apis: [],
        line: 3,
        dynamic: true,
        unsupported: "non-literal dynamic import",
      },
      {
        specifier: "<require>",
        apis: [],
        line: 4,
        dynamic: true,
        unsupported: "non-literal require",
      },
    ])
  })
})

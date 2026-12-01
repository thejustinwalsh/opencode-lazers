import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  TYPESCRIPT_LANGUAGE_SERVICE_VERSION,
  TYPESCRIPT_SURFACE_VERSION,
} from "../../src/code-review/providers/typescript/types.ts"
import {
  assertReviewPackageFiles,
  reviewPackageFiles,
  reviewProducers,
} from "./review-package-files.ts"

test("TypeScript surface export includes its shared Tree-sitter worker and WASM assets", async () => {
  const root = fileURLToPath(new URL("../..", import.meta.url))
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as {
    exports: Record<string, { default?: string }>
    dependencies: Record<string, string>
  }
  const producer = reviewProducers.find(
    ({ specifier }) => specifier === "opencode-lazers/code-review/typescript-surface",
  )

  expect(manifest.exports["./code-review/typescript-surface"]?.default).toBe(
    "./dist/code-review-typescript-surface.js",
  )
  expect(manifest.dependencies["typescript-ls"]).toBe("npm:typescript@5.9.3")
  expect(producer).toEqual({
    specifier: "opencode-lazers/code-review/typescript-surface",
    version: TYPESCRIPT_SURFACE_VERSION,
    api: "dist/code-review-typescript-surface.js",
    workers: ["dist/code-review-symbols-worker.js"],
    assets: [
      "dist/web-tree-sitter.wasm",
      "dist/tree-sitter-typescript.wasm",
      "dist/tree-sitter-tsx.wasm",
      "dist/tree-sitter-javascript.wasm",
    ],
  })
})

test("TypeScript language-service export packages its hosted worker", async () => {
  const root = fileURLToPath(new URL("../..", import.meta.url))
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as {
    exports: Record<string, { default?: string }>
    dependencies: Record<string, string>
  }
  const producer = reviewProducers.find(
    ({ specifier }) => specifier === "opencode-lazers/code-review/typescript",
  )

  expect(manifest.exports["./code-review/typescript"]?.default).toBe(
    "./dist/code-review-typescript.js",
  )
  expect(manifest.dependencies["typescript-ls"]).toBe("npm:typescript@5.9.3")
  expect(producer).toEqual({
    specifier: "opencode-lazers/code-review/typescript",
    version: TYPESCRIPT_LANGUAGE_SERVICE_VERSION,
    api: "dist/code-review-typescript.js",
    workers: ["dist/code-review-typescript-worker.js"],
    assets: [],
  })
})

test("staged Review package validation catches omitted workers and WASM assets", async () => {
  const root = await mkdtemp(join(tmpdir(), "lazers-review-package-"))
  try {
    for (const file of reviewPackageFiles) {
      const path = join(root, file)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, "")
    }
    await assertReviewPackageFiles(root)

    for (const producer of reviewProducers) {
      for (const file of [...producer.workers, ...producer.assets]) {
        await rm(join(root, file))
        await expect(assertReviewPackageFiles(root)).rejects.toThrow(
          `Missing Review package runtime file: ${file}`,
        )
        await writeFile(join(root, file), "")
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

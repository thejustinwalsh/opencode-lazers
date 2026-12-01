import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import { readFile, rm } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
import { build } from "vite"
import solid from "vite-plugin-solid"

test("mounted discussion requests one older page while a request is in flight", async () => {
  const root = fileURLToPath(new URL("../../..", import.meta.url))
  const outDir = join(root, "node_modules/.cache/symbol-reading-comments")
  await build({
    configFile: false,
    root,
    logLevel: "silent",
    plugins: [solid()],
    resolve: { conditions: ["browser", "development", "module"] },
    build: {
      emptyOutDir: true,
      outDir,
      minify: false,
      lib: {
        entry: fileURLToPath(new URL("./comments-entry.tsx", import.meta.url)),
        name: "CommentsFixture",
        formats: ["iife"],
        fileName: "comments",
      },
    },
  })
  const dom = new Window({ url: "https://review.localhost" })
  try {
    dom.eval(await readFile(join(outDir, "comments.iife.js"), "utf8"))
    expect((dom as unknown as { __commentsResult: unknown }).__commentsResult).toEqual({
      calls: 1,
      label: "Discussion comments, newest first",
      hasOlderButton: false,
    })
  } finally {
    dom.happyDOM.abort()
    await rm(outDir, { recursive: true, force: true })
  }
})

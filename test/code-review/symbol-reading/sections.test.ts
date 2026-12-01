import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import { readFile, rm } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
import { build } from "vite"
import solid from "vite-plugin-solid"
import { rmSync } from "node:fs"
import {
  makeCodeReviewFixture,
  type CodeReviewFixtureResources,
} from "../../../src/code-review/analysis/test-fixture.ts"
import {
  prepareLandedComparisons,
  setupNativeConsumers,
} from "../consumer-integration/native-consumers.ts"
import type { ReaderPool } from "../../../src/streams/pool.ts"
import type { StreamsService } from "../../../src/streams/rpc.ts"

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

test("registered comment cursor traverses descending indexed ties when a reply arrives", async () => {
  const resources: CodeReviewFixtureResources = { roots: [], repositories: [] }
  const pools: ReaderPool[] = []
  const streamServices: StreamsService[] = []
  try {
    const fixture = makeCodeReviewFixture(resources)
    const landed = await prepareLandedComparisons(fixture)
    const { transport } = setupNativeConsumers(fixture, { pools, streamServices })
    const signal = new AbortController().signal
    const source = fixture.resolver.sourceIdentity(landed.head.comparison, "head", "src/a.ts")
    const discussion = transport.discussions!
    const thread = await discussion.createThread(
      {
        source,
        range: { startLine: 1, endLine: 1, startCol: 0, endCol: 1 },
        requestID: "cursor-thread",
      },
      signal,
    )
    const one = await discussion.appendComment(thread.id, "one", "cursor-one", signal)
    const two = await discussion.appendComment(thread.id, "two", "cursor-two", signal)
    fixture.repository.atomic((db) =>
      db
        .query("UPDATE code_review_discussion_comments SET created_at=1 WHERE thread_id=?")
        .run(thread.id),
    )
    const reader = discussion.comments(thread.id, signal, 1)
    try {
      const first = await reader.next()
      const reply = await discussion.appendComment(thread.id, "reply", "cursor-reply", signal)
      const second = await reader.next()
      const ids = [one.id, two.id].sort().reverse()
      expect(first.rows[0]?.comment_id).toBe(ids[0])
      expect(second.rows[0]?.comment_id).toBe(ids[1])
      expect(reply.id).not.toBe(ids[0])
      expect(reply.id).not.toBe(ids[1])
    } finally {
      await reader.close()
    }
  } finally {
    for (const service of streamServices) service.dispose()
    for (const pool of pools) await pool.close()
    for (const repository of resources.repositories) repository.close()
    for (const root of resources.roots) rmSync(root, { recursive: true, force: true })
  }
})

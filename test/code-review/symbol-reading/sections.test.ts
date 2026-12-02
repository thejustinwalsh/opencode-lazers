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

async function mount(entry: "comments" | "pierre") {
  const root = fileURLToPath(new URL("../../..", import.meta.url))
  const outDir = join(root, `node_modules/.cache/symbol-reading-${entry}`)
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
        entry: fileURLToPath(new URL(`./${entry}/dom-entry.tsx`, import.meta.url)),
        name: "CommentsFixture",
        formats: ["iife"],
        fileName: "comments",
      },
    },
  })
  const dom = new Window({ url: "https://review.localhost" })
  dom.eval(await readFile(join(outDir, "comments.iife.js"), "utf8"))
  return {
    dom,
    close: async () => {
      dom.happyDOM.abort()
      await rm(outDir, { recursive: true, force: true })
    },
  }
}

test("mounted discussion requests one older page while a request is in flight", async () => {
  const { dom, close } = await mount("comments")
  const reply = (
    dom as unknown as {
      __replyFixture: {
        read(): string[]
        post(): void
        page(): void
        readCount(): number
        releaseOlder(): void
        close(): void
        errors: string[]
      }
    }
  ).__replyFixture
  try {
    expect((dom as unknown as { __commentsResult: unknown }).__commentsResult).toEqual({
      calls: 1,
      label: "Discussion comments, newest first",
      hasOlderButton: false,
    })
    await dom.happyDOM.whenAsyncComplete()
    expect(reply.read()).toEqual(["newer"])
    reply.page()
    reply.page()
    expect(reply.readCount()).toBe(2)
    reply.post()
    await dom.happyDOM.whenAsyncComplete()
    expect(reply.read()).toEqual(["posted reply", "newer"])
    reply.releaseOlder()
    await dom.happyDOM.whenAsyncComplete()
    expect(reply.errors).toEqual([])
    expect(reply.read()).toEqual(["posted reply", "newer", "older"])
  } finally {
    reply.close()
    await close()
  }
})

test("mounted Pierre sections preserve real coordinates, disclosure and exact read marks", async () => {
  const { dom, close } = await mount("pierre")
  const fixture = (
    dom as unknown as {
      __sectionFixture: {
        state(): {
          move?: string
          body?: string
          outside?: string
          mark?: string
          movedLine: boolean
          changedLine: boolean
          outsideLine: boolean
        }
        dispose(): void
        toggle(name: string): void
        before(): void
        markBody(): void
        changePin(): void
        selectMoved(): void
        layout(): void
        arriveFinding(): void
        showFullFile(): void
        showSections(): void
      }
    }
  ).__sectionFixture
  try {
    for (let i = 0; i < 150 && !fixture.state().outsideLine; i++) await Bun.sleep(10)
    expect(fixture.state()).toMatchObject({
      move: "false",
      body: "true",
      outside: "true",
      mark: "false",
      movedLine: false,
      changedLine: true,
      outsideLine: true,
      baseContextSide: "change-deletion",
    })
    fixture.before()
    expect(fixture.state()).toMatchObject({
      selected: { path: "src/old.ts", side: "base", line: 21 },
    })
    fixture.toggle("moved · relocated")
    for (let i = 0; i < 150 && !fixture.state().movedLine; i++) await Bun.sleep(10)
    expect(fixture.state()).toMatchObject({ move: "true", movedLine: true })
    fixture.selectMoved()
    fixture.layout()
    expect(fixture.state()).toMatchObject({
      selection: { id: "src/a.ts", range: { start: 3, end: 3, side: "additions" } },
    })
    fixture.arriveFinding()
    expect(fixture.state()).toMatchObject({
      finding: true,
      navigationPending: false,
      selection: { id: "src/a.ts", range: { start: 3, end: 3, side: "additions" } },
    })
    fixture.showFullFile()
    expect(fixture.state()).toMatchObject({
      move: undefined,
      selectionEvents: 0,
      selection: { id: "src/a.ts", range: { start: 3, end: 3, side: "additions" } },
    })
    fixture.showSections()
    expect(fixture.state()).toMatchObject({
      move: "true",
      selectionEvents: 0,
      selection: { id: "src/a.ts", range: { start: 3, end: 3, side: "additions" } },
    })
    fixture.markBody()
    expect(fixture.state()).toMatchObject({ body: "false", mark: "true" })
    fixture.toggle("body · body")
    expect(fixture.state()).toMatchObject({ body: "true", mark: "true" })
    fixture.changePin()
    expect(fixture.state()).toMatchObject({ body: "true", mark: "false", move: "false" })
  } finally {
    fixture.dispose()
    await close()
  }
})

test("registered comment cursor traverses descending indexed ties when a reply arrives", async () => {
  const resources: CodeReviewFixtureResources = { roots: [], repositories: [] }
  const pools: ReaderPool[] = []
  const streamServices: StreamsService[] = []
  try {
    const fixture = makeCodeReviewFixture(resources)
    const landed = await prepareLandedComparisons(fixture)
    let refreshes = 0
    const { transport } = setupNativeConsumers(fixture, { pools, streamServices }, () => {
      refreshes++
    })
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
      const afterFirst = refreshes
      const reply = await discussion.appendComment(thread.id, "reply", "cursor-reply", signal)
      // Exercise the live head refresh before asking for the second page.
      for (let n = 0; n < 100 && refreshes === afterFirst; n++) await Bun.sleep(10)
      expect(refreshes).toBeGreaterThan(afterFirst)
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

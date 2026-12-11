import { afterEach, expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin/effect"
import { Agent, Location } from "@opencode/plugin/effect"
import { Session } from "@opencode/schema/session"
import type { ToolEditor } from "@opencode/plugin/effect/tool"
import { Effect, Schema } from "effect"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { git } from "../../../src/runner/artifacts.ts"
import { TaskRepository } from "../../../src/storage.ts"
import { ProjectIndex } from "../../../src/context/index.ts"
import { nativeContextPermission, registerContextTools } from "../../../src/context/tools.ts"
import { MAX_SOURCE_BYTES } from "../../../src/context/source.ts"
import { decodeHit, encodeHit, MAX_TOTAL_SOURCE_BYTES } from "../../../src/context/search/model.ts"
import {
  currentSourceFiles,
  currentRepoMap,
  frozenPlanMap,
  freezePlanMap,
  repoMapSource,
} from "../../../src/context/repo-map-store.ts"
import { ContextSourceSearchStore } from "../../../src/context/search/store.ts"

type RegisteredTool = Parameters<ToolEditor["add"]>[0]
type Fixture = Awaited<ReturnType<typeof setup>>

const sessionID = Session.ID.make("ses_search")
const messageID = Schema.decodeUnknownSync(Schema.String.pipe(Schema.brand("Session.Message.ID")))(
  "message",
)
const callContext = {
  sessionID,
  agent: Agent.ID.make("lazers-implementor"),
  messageID,
  id: Schema.decodeUnknownSync(Schema.String.pipe(Schema.brand("Tool.CallID")))("call"),
  progress: () => Effect.void,
} as unknown as Parameters<RegisteredTool["execute"]>[1]

const roots: string[] = []
const cleanups: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function setup(files: Record<string, string>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lazers-source-search-")))
  roots.push(root)
  git(root, ["init", "--initial-branch=main"])
  mkdirSync(join(root, "src"))
  writeFileSync(join(root, "README.md"), "search fixture")
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  git(root, ["add", "."])
  git(root, ["commit", "-m", "search fixture"])

  const repository = new TaskRepository(join(root, "tasks.sqlite"), root)
  const denied = new Set<string>()
  const tools = new Map<string, RegisteredTool>()
  const editor: ToolEditor = {
    add: (tool) => tools.set(tool.name, tool),
    list: () => [],
    get: () => undefined,
    namespace: () => {},
    update: () => {},
    remove: () => {},
  }
  const context = {
    location: Schema.decodeUnknownSync(Location.Info)({
      directory: root,
      project: { id: "search", directory: root, canonical: root },
    }),
    permission: {
      assert: ({ action, resources }: { action: string; resources: readonly string[] }) =>
        action === "read" && resources.some((resource) => denied.has(relative(root, resource)))
          ? Effect.fail(new Error("Read permission revoked"))
          : Effect.void,
    },
    tool: {
      transform: (callback: (editor: ToolEditor) => void) =>
        Effect.sync(() => {
          callback(editor)
          return { dispose: Effect.void }
        }),
    },
  } as unknown as Plugin.Context
  const index = new ProjectIndex(
    root,
    join(root, "cache"),
    repository,
    nativeContextPermission(context),
  )
  await Effect.runPromise(Effect.scoped(registerContextTools(context, index)))
  cleanups.push(() => {
    index.close()
    repository.close()
  })
  return { root, repository, index, tools, denied }
}

async function callTool(fixture: Fixture, name: string, input: unknown) {
  const tool = fixture.tools.get(name)
  if (!tool) throw new Error(`Tool not registered: ${name}`)
  return await Effect.runPromise(tool.execute(input, callContext))
}

const principal = { sessionID, agent: "lazers-implementor" }

test("registered search ranks exact symbols, returns current declaration context, and expands its ID", async () => {
  const fixture = await setup({
    "src/cache.ts": [
      "export function recoverCache(value: string) {",
      '  const strategy = "cache recovery"',
      "  return value + strategy",
      "}",
      "",
    ].join("\n"),
    "src/lexical.ts": [
      "export function repair() {",
      '  const note = "recoverCache"',
      "  return note",
      "}",
      "",
    ].join("\n"),
  })
  const frozen = await freezePlanMap(fixture.repository, "plan-search", fixture.root)

  const first = (await callTool(fixture, "lz-source-search", { query: "recoverCache" })).output
  expect(first.hits[0]).toMatchObject({
    source: { path: "src/cache.ts", revision: expect.any(String) },
    symbol: { name: "recoverCache", qualifiedName: "recoverCache" },
    matchKind: "name",
    parseState: "parsed",
    range: { startLine: 1, endLine: 4 },
  })
  expect(first.hits[0].context).toContain("return value + strategy")
  expect(first.metrics.contextTokens).toBeGreaterThan(0)
  expect(first.metrics.parsedFiles).toBeGreaterThan(0)
  expect(first.coverage.status).toBe("complete")

  const second = (await callTool(fixture, "lz-source-search", { query: "recoverCache" })).output
  expect(second.hits[0].id).toBe(first.hits[0].id)
  expect(second.hits[0].source.id).toBe(first.hits[0].source.id)
  expect(second.metrics.cacheHits).toBeGreaterThan(0)
  expect(second.metrics.parsedFiles).toBe(0)

  const expanded = (await callTool(fixture, "lz-source-expand", { hitIDs: [first.hits[0].id] }))
    .output.expansions[0]
  expect(expanded).toMatchObject({
    status: "ready",
    source: first.hits[0].source,
    symbol: first.hits[0].symbol,
    range: first.hits[0].range,
  })
  expect(expanded.code).toContain("return value + strategy")
  expect(frozenPlanMap(fixture.repository, "plan-search")).toEqual(frozen)
})

test("exact paths and literals outrank lexical topic matches with stable bounded results", async () => {
  const fixture = await setup({
    "src/literal.ts": [
      "export function explainFallback() {",
      '  const note = "fallback chain"',
      "  return note",
      "}",
      "",
    ].join("\n"),
    "src/fallback-chain.ts": "export function topicOnly() { return 1 }\n",
  })
  const literal = (
    await callTool(fixture, "lz-source-search", { query: "fallback chain", limit: 1 })
  ).output
  expect(literal.hits).toHaveLength(1)
  expect(literal.hits[0]).toMatchObject({
    source: { path: "src/literal.ts" },
    matchKind: "literal",
    symbol: { name: "explainFallback" },
  })
  expect(literal.hasMore).toBe(true)

  const path = (await callTool(fixture, "lz-source-search", { query: "src/fallback-chain.ts" }))
    .output.hits[0]
  expect(path).toMatchObject({
    source: { path: "src/fallback-chain.ts" },
    matchKind: "path",
    score: 1_600,
  })
})

test("long lexical queries cannot outrank an exact literal", async () => {
  const terms = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda omega"
  const fixture = await setup({
    "src/literal.ts": `export function exactLiteral() { return "${terms}" }\n`,
    "src/lexical.ts": `export function lexical(${terms
      .split(" ")
      .map((term) => `${term}: string`)
      .join(", ")}) {
  return [${terms.split(" ").join(", ")}]
}\n`,
  })
  const result = (await callTool(fixture, "lz-source-search", { query: terms })).output
  expect(result.hits[0]).toMatchObject({
    source: { path: "src/literal.ts" },
    matchKind: "literal",
  })
  expect(result.hits.some((hit: { matchKind: string }) => hit.matchKind === "lexical")).toBe(true)
})

test("fact paging reaches later declarations and code context stays within response bounds", async () => {
  const declarations = Array.from(
    { length: 100 },
    (_, index) => `export function helper${index}() { return ${index} }`,
  )
  declarations.push(
    `export function targetAfterPage() {\n  const text = "${"x".repeat(40_000)}"\n  return text\n}`,
  )
  const fixture = await setup({ "src/many.ts": `${declarations.join("\n")}\n` })
  const hit = (await callTool(fixture, "lz-source-search", { query: "targetAfterPage" })).output
    .hits[0]!
  expect(hit).toMatchObject({
    source: { path: "src/many.ts" },
    symbol: { name: "targetAfterPage" },
    parseState: "parsed",
  })
  expect(hit.context.length).toBeLessThanOrEqual(8_192)
  expect(hit.truncated).toBe(true)

  const expanded = (await callTool(fixture, "lz-source-expand", { hitIDs: [hit.id] })).output
    .expansions[0]!
  expect(expanded.status).toBe("ready")
  expect(expanded.code?.length).toBeLessThanOrEqual(32_000)
  expect(expanded.truncated).toBe(true)
})

test("project fact eviction walks bounded keyset pages past the first hundred indexes", async () => {
  const fixture = await setup({ "src/index.ts": "export const indexed = true\n" })
  const store = new ContextSourceSearchStore(fixture.repository)
  fixture.repository.atomic((db) => {
    const insert = db.query(
      `INSERT INTO context_source_search_indexes(
        project_directory,fact_id,content_hash,producer_version,state,symbol_count,fact_bytes,
        last_used_at
      ) VALUES(?,?,?,?,?,?,?,?)`,
    )
    for (let index = 0; index < 10_000; index++) {
      insert.run(
        fixture.repository.projectDirectory,
        `fact-${index}`,
        `hash-${index}`,
        "producer",
        "no-grammar",
        0,
        0,
        index,
      )
    }
  })

  store.writeIndex({
    factID: "protected-fact",
    contentHash: "current",
    producerVersion: "producer",
    state: "no-grammar",
    facts: [],
  })
  const retained = fixture.repository.read(
    (db) =>
      db
        .query<{ count: number }, [string]>(
          "SELECT count(*) AS count FROM context_source_search_indexes WHERE project_directory=?",
        )
        .get(fixture.repository.projectDirectory)!.count,
  )
  const oldest = fixture.repository.read((db) =>
    db
      .query<{ fact_id: string }, [string, string]>(
        "SELECT fact_id FROM context_source_search_indexes WHERE project_directory=? AND fact_id=?",
      )
      .get(fixture.repository.projectDirectory, "fact-0"),
  )
  const newest = fixture.repository.read((db) =>
    db
      .query<{ fact_id: string }, [string, string]>(
        "SELECT fact_id FROM context_source_search_indexes WHERE project_directory=? AND fact_id=?",
      )
      .get(fixture.repository.projectDirectory, "fact-9999"),
  )
  expect(retained).toBe(10_000)
  expect(oldest).toBeNull()
  expect(newest?.fact_id).toBe("fact-9999")
})

test("source indexing stops before reading beyond its aggregate byte budget", async () => {
  const fullFileCount = MAX_TOTAL_SOURCE_BYTES / MAX_SOURCE_BYTES
  const fullSource = `${" ".repeat(MAX_SOURCE_BYTES - 1)}\n`
  const files = Object.fromEntries([
    ...Array.from({ length: fullFileCount }, (_, index) => [
      `src/${String(index).padStart(2, "0")}-large.ts`,
      fullSource,
    ]),
    ["src/zz-over-budget.ts", " "],
  ])
  const fixture = await setup(files)

  const result = (await callTool(fixture, "lz-source-search", { query: "absent-query" })).output

  expect(result.metrics.filesRead).toBe(fullFileCount)
  expect(result.metrics.bytesRead).toBe(MAX_TOTAL_SOURCE_BYTES)
  expect(result.coverage).toMatchObject({
    status: "partial",
    selectedFiles: fullFileCount + 1,
    scannedFiles: fullFileCount,
    omittedFiles: 1,
    reason: "byte-limit",
  })
})

test("oversized selected files report byte-limit coverage and do not block later sources", async () => {
  const fixture = await setup({
    "src/00-oversized.ts": `//${"x".repeat(MAX_SOURCE_BYTES)}\n`,
    "src/zz-small.ts": "export const target = true\n",
  })

  const result = (await callTool(fixture, "lz-source-search", { query: "target" })).output

  expect(result.hits[0]?.source.path).toBe("src/zz-small.ts")
  expect(result.coverage).toMatchObject({
    status: "partial",
    selectedFiles: 2,
    scannedFiles: 1,
    omittedFiles: 1,
    reason: "byte-limit",
  })
  expect(result.metrics.bytesRead).toBeLessThan(MAX_SOURCE_BYTES)
})

test("current content overlays replace stale hits and unchanged parser facts are reused", async () => {
  const fixture = await setup({
    "src/cache.ts": ["export function recoverCache() {", '  return "old-cache"', "}", ""].join(
      "\n",
    ),
    "src/other.ts": "export const stable = true\n",
  })
  const before = (await callTool(fixture, "lz-source-search", { query: "recoverCache" })).output
    .hits[0]!
  writeFileSync(
    join(fixture.root, "src/cache.ts"),
    ["export function recoverCache() {", '  return "fresh-overlay"', "}", ""].join("\n"),
  )

  const stale = (await callTool(fixture, "lz-source-expand", { hitIDs: [before.id] })).output
    .expansions[0]
  expect(stale).toMatchObject({ status: "stale", source: null, code: null })

  const after = (await callTool(fixture, "lz-source-search", { query: "fresh-overlay" })).output
  expect(after.hits[0]).toMatchObject({
    source: { path: "src/cache.ts" },
    symbol: { name: "recoverCache" },
    parseState: "parsed",
  })
  expect(after.hits[0].context).toContain("fresh-overlay")
  expect(after.hits[0].source.id).not.toBe(before.source.id)
  expect(after.metrics.cacheHits).toBeGreaterThan(0)
  expect(after.metrics.parsedFiles).toBeGreaterThan(0)
})

test("source filters and confidential paths constrain results; syntax errors stay explicit", async () => {
  const fixture = await setup({
    "src/visible.ts": "export const visible = 'visible-canary'\n",
    "src/hidden.ts": "export const hidden = 'hidden-canary'\n",
    "src/credentials.ts": "export const leaked = 'credential-canary'\n",
    "src/broken.ts": 'export function broken( {\n  return "broken-canary"\n}\n',
  })
  fixture.repository.atomic((db) => {
    db.query(
      `INSERT INTO repo_map_sources(project_directory,include,exclude,updated_at)
       VALUES(?,?,?,?)`,
    ).run(
      fixture.index.root,
      JSON.stringify(["src/**"]),
      JSON.stringify(["src/hidden.ts"]),
      Date.now(),
    )
  })
  expect(repoMapSource(fixture.repository, fixture.index.root)).toEqual({
    include: ["src/**"],
    exclude: ["src/hidden.ts"],
  })
  expect(
    (await currentSourceFiles(fixture.repository, fixture.index.root, fixture.root)).files,
  ).not.toContain("src/hidden.ts")

  const hidden = (await callTool(fixture, "lz-source-search", { query: "hidden-canary" })).output
  const confidential = (await callTool(fixture, "lz-source-search", { query: "credential-canary" }))
    .output
  expect(hidden.hits).toEqual([])
  expect(confidential.hits).toEqual([])
  const visible = (await callTool(fixture, "lz-source-search", { query: "visible-canary" })).output
    .hits[0]!
  fixture.repository.atomic((db) => {
    db.query(`UPDATE repo_map_sources SET exclude=?,updated_at=? WHERE project_directory=?`).run(
      JSON.stringify(["src/hidden.ts", "src/visible.ts"]),
      Date.now(),
      fixture.index.root,
    )
  })
  const filtered = (await callTool(fixture, "lz-source-expand", { hitIDs: [visible.id] })).output
    .expansions[0]
  expect(filtered).toMatchObject({ status: "stale", source: null, code: null })

  const broken = (await callTool(fixture, "lz-source-search", { query: "src/broken.ts" })).output
    .hits[0]!
  expect(broken).toMatchObject({
    symbol: null,
    parseState: "syntax-error",
    matchKind: "path",
  })
  const expansion = (await callTool(fixture, "lz-source-expand", { hitIDs: [broken.id] })).output
    .expansions[0]
  expect(expansion).toMatchObject({ status: "unsupported", parseState: "syntax-error" })
  expect(expansion.code).toContain("broken-canary")
})

test("a worktree uses the canonical project's stored filter, not a participant-local authority", async () => {
  const files = {
    "src/public.ts": "export const publicValue = 'public-canary'\n",
    "src/private.ts": "export const privateValue = 'private-canary'\n",
  }
  const canonical = await setup(files)
  const participant = await setup(files)
  canonical.repository.atomic((db) => {
    const insert = db.query(
      "INSERT INTO repo_map_sources(project_directory,include,exclude,updated_at) VALUES(?,?,?,?)",
    )
    insert.run(canonical.repository.projectDirectory, '["src/**"]', '["src/private.ts"]', 1)
    insert.run(participant.index.root, '["src/**"]', "[]", 2)
  })
  const index = new ProjectIndex(
    participant.root,
    join(participant.root, "shared-cache"),
    canonical.repository,
    async () => true,
  )
  cleanups.push(() => index.close())
  const result = await index.searchSources(principal, { query: "private-canary" })
  expect(result.hits).toEqual([])
  expect(
    (await currentSourceFiles(canonical.repository, participant.index.root, canonical.root)).files,
  ).toEqual(["src/public.ts"])
  const map = await currentRepoMap(canonical.repository, participant.index.root, canonical.root)
  expect(map.text).toContain("src/public.ts")
  expect(map.text).not.toContain("src/private.ts")
})

test("read permission is checked again for expansion and denied paths never appear in search", async () => {
  const fixture = await setup({
    "src/private.ts": "export function privatePath() { return 'private-canary' }\n",
    "src/public.ts": "export function publicPath() { return 'public-canary' }\n",
  })
  fixture.denied.add("src/private.ts")
  const deniedSearch = (await callTool(fixture, "lz-source-search", { query: "private-canary" }))
    .output
  expect(deniedSearch.hits).toEqual([])
  expect(deniedSearch.coverage).toMatchObject({
    status: "partial",
    omittedFiles: 1,
    reason: "permission-denied",
  })

  fixture.denied.clear()
  const result = (await callTool(fixture, "lz-source-search", { query: "private-canary" })).output
  expect(result.hits[0]?.source.path).toBe("src/private.ts")
  fixture.denied.add("src/private.ts")
  const expansion = (await callTool(fixture, "lz-source-expand", { hitIDs: [result.hits[0]!.id] }))
    .output.expansions[0]
  expect(expansion).toMatchObject({
    status: "denied",
    source: null,
    code: null,
  })
})

test("worktree and repository revision changes invalidate previously returned IDs", async () => {
  const fixture = await setup({
    "src/main.ts": "export function stableName() { return 'same source' }\n",
  })
  const hit = (await callTool(fixture, "lz-source-search", { query: "stableName" })).output.hits[0]!

  const otherRoot = mkdtempSync(join(tmpdir(), "lazers-source-worktree-"))
  roots.push(otherRoot)
  git(otherRoot, ["init", "--initial-branch=main"])
  mkdirSync(join(otherRoot, "src"))
  writeFileSync(join(otherRoot, "README.md"), "other checkout")
  writeFileSync(
    join(otherRoot, "src/main.ts"),
    "export function stableName() { return 'same source' }\n",
  )
  git(otherRoot, ["add", "."])
  git(otherRoot, ["commit", "-m", "other checkout"])
  const otherIndex = new ProjectIndex(
    otherRoot,
    join(otherRoot, "cache"),
    fixture.repository,
    async () => true,
  )
  const otherExpansion = await otherIndex.expandSources(principal, { hitIDs: [hit.id] })
  expect(otherExpansion.expansions[0]).toMatchObject({ status: "stale", code: null })
  otherIndex.close()

  writeFileSync(join(fixture.root, "README.md"), "new repository revision")
  git(fixture.root, ["add", "README.md"])
  git(fixture.root, ["commit", "-m", "advance source revision"])
  const revisionExpansion = (await callTool(fixture, "lz-source-expand", { hitIDs: [hit.id] }))
    .output.expansions[0]
  expect(revisionExpansion).toMatchObject({ status: "stale", code: null })
})

test("binary, invalid UTF-8, ignored and symlinked sources never return code", async () => {
  const fixture = await setup({
    "src/target.ts": "export const target = 'safe-target'\n",
    "src/binary.ts": "export const binary = 'unsafe-canary'\0\n",
    "src/invalid.ts": "export const invalid = 'unsafe-canary'\n",
  })
  const hit = (await callTool(fixture, "lz-source-search", { query: "safe-target" })).output
    .hits[0]!
  const outside = mkdtempSync(join(tmpdir(), "lazers-source-outside-"))
  roots.push(outside)
  writeFileSync(join(outside, "private.ts"), "export const privateValue = 'unsafe-canary'\n")
  writeFileSync(join(fixture.root, ".gitignore"), "src/ignored.ts\n")
  writeFileSync(join(fixture.root, "src/ignored.ts"), "export const ignored = 'unsafe-canary'\n")
  writeFileSync(join(fixture.root, "src/invalid.ts"), new Uint8Array([0xff, 0xfe]))
  symlinkSync(join(outside, "private.ts"), join(fixture.root, "src/link.ts"))
  symlinkSync(outside, join(fixture.root, "src/linked-directory"))
  const result = (await callTool(fixture, "lz-source-search", { query: "unsafe-canary" })).output
  expect(result.hits).toEqual([])
  expect(result.coverage.status).toBe("partial")

  rmSync(join(fixture.root, "src/target.ts"))
  symlinkSync(join(outside, "private.ts"), join(fixture.root, "src/target.ts"))
  const expanded = (await callTool(fixture, "lz-source-expand", { hitIDs: [hit.id] })).output
    .expansions[0]
  expect(expanded).toMatchObject({ status: "stale", source: null, code: null })
})

test("expansion rejects a different parser version even with a valid reference checksum", async () => {
  const fixture = await setup({ "src/version.ts": "export const versioned = true\n" })
  const hit = (await callTool(fixture, "lz-source-search", { query: "versioned" })).output.hits[0]!
  const reference = decodeHit(hit.id)!
  const oldVersion = encodeHit({ ...reference, producerVersion: "obsolete-parser" })
  const expanded = (await callTool(fixture, "lz-source-expand", { hitIDs: [oldVersion] })).output
    .expansions[0]
  expect(expanded).toMatchObject({ status: "stale", source: null, code: null })
})

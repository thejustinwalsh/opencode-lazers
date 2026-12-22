import { afterEach, expect, test } from "bun:test"
import { Buffer } from "node:buffer"
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { CodeReviewSymbolProducer } from "./producer.ts"
import {
  git,
  makeCodeReviewFixture,
  type CodeReviewFixtureResources,
} from "../analysis/test-fixture.ts"

const roots: string[] = []
const repositories: CodeReviewFixtureResources["repositories"] = []

afterEach(() => {
  for (const repository of repositories.splice(0)) repository.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("symbols and sections resolve only pinned comparison sources and retain derived facts", async () => {
  const fixture = makeCodeReviewFixture({ roots, repositories })
  const signal = new AbortController().signal
  const comparison = await fixture.resolver.resolve(
    {
      taskID: fixture.taskID,
      mode: "attempt",
      attemptID: fixture.secondAttemptID,
    } as never,
    signal,
  )
  const source = fixture.resolver.sourceIdentity(comparison, "head", "src/a.ts")
  const liveComparison = await fixture.resolver.resolve(
    {
      taskID: fixture.taskID,
      mode: "live",
      attemptID: fixture.secondAttemptID,
    } as never,
    signal,
  )
  const liveSource = fixture.resolver.sourceIdentity(liveComparison, "head", "src/a.ts")
  const producer = new CodeReviewSymbolProducer(fixture.resolver)
  rmSync(fixture.workerWorkspace, { recursive: true, force: true })

  const page = await producer.symbols({ source, limit: 1 }, signal)
  expect(page).toMatchObject({
    source,
    state: "parsed",
    symbols: [{ name: "answer", kind: "const" }],
    nextCursor: null,
  })
  await expect(producer.symbols({ source: liveSource }, signal)).resolves.toMatchObject({
    state: "parsed",
    symbols: [{ name: "answer", kind: "const" }],
  })

  const sections = await producer.sections(
    { comparisonID: comparison.identity.comparisonID, path: "src/a.ts" },
    signal,
  )
  expect(sections).toMatchObject({
    comparison: comparison.identity,
    sourceID: expect.any(String),
    state: "ready",
  })
  expect(
    sections.sections.some(
      (section) =>
        section.kind === "symbol" && section.name === "answer" && section.change === "body",
    ),
  ).toBe(true)

  const unsupported = await producer.symbols(
    { source: fixture.resolver.sourceIdentity(comparison, "head", "package.json") },
    signal,
  )
  expect(unsupported).toMatchObject({ state: "no-grammar", symbols: [], nextCursor: null })

  const fileFallback = await producer.sections(
    { comparisonID: comparison.identity.comparisonID, path: "package.json" },
    signal,
  )
  expect(fileFallback).toMatchObject({ state: "fallback", sections: [], nextCursor: null })

  await expect(
    producer.symbols({ source: { ...source, revision: "c".repeat(40) }, limit: 1 }, signal),
  ).rejects.toThrow("Pinned source is unavailable")
  await expect(
    producer.symbols({ source: { ...source, projectID: "another-project" } }, signal),
  ).rejects.toThrow("another project")
  const foreignCursor = Buffer.from(
    JSON.stringify({ version: 1, identity: "f".repeat(64), offset: 0 }),
  ).toString("base64url")
  await expect(producer.symbols({ source, cursor: foreignCursor }, signal)).rejects.toThrow(
    "does not belong to this pinned result",
  )
})

test("semantic reads classify declarations and opt into Difftastic signature marks", async () => {
  const fixture = makeCodeReviewFixture({ roots, repositories })
  writeFileSync(
    join(fixture.projectDirectory, "src/a.ts"),
    "export function answer(\r\n\tcafé: number,\r\n\tinput: number) { return input + 2 }\nexport function stable(input: number) { return input + 1 }\nexport const removed = 1\n",
  )
  writeFileSync(
    join(fixture.projectDirectory, "src/moved.ts"),
    "export function carried(input: number) { return input + 1 }\n",
  )
  git(fixture.projectDirectory, "add", "-A")
  git(fixture.projectDirectory, "commit", "-m", "semantic base")
  const base = git(fixture.projectDirectory, "rev-parse", "HEAD")
  writeFileSync(
    join(fixture.projectDirectory, "src/a.ts"),
    'export function answer(\r\n\tcafé: number,\r\n\tinput: string) { return input + "!" }\nexport function stable(input: number) { const result = answer(input, String(input * 2)); return result }\nexport const added = 3\n',
  )
  writeFileSync(
    join(fixture.projectDirectory, "src/other.ts"),
    "export function carried(input: number) { return input + 1 }\n",
  )
  rmSync(join(fixture.projectDirectory, "src/moved.ts"))
  git(fixture.projectDirectory, "add", "-A")
  git(fixture.projectDirectory, "commit", "-m", "semantic head")
  const head = git(fixture.projectDirectory, "rev-parse", "HEAD")
  fixture.repository.atomic((db) => {
    db.query("UPDATE runner_attempts SET base_commit=?,artifact=? WHERE id=?").run(
      base,
      head,
      fixture.secondAttemptID,
    )
    db.query("UPDATE runner_nodes SET artifact=? WHERE plan_id=? AND task_id=?").run(
      head,
      fixture.planID,
      fixture.taskID,
    )
    db.query("UPDATE runner_plans SET artifact=? WHERE id=?").run(head, fixture.planID)
  })
  const comparison = await fixture.resolver.resolve(
    { taskID: fixture.taskID, mode: "attempt", attemptID: fixture.secondAttemptID } as never,
    new AbortController().signal,
  )
  const producer = new CodeReviewSymbolProducer(fixture.resolver)
  const page = await producer.semantic(
    { comparisonID: comparison.identity.comparisonID, limit: 100 },
    new AbortController().signal,
  )
  expect(page.state).toBe("ready")
  const symbols = page.sections.filter((section) => section.kind === "symbol")
  expect(symbols).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "answer", change: "sig" }),
      expect.objectContaining({ name: "stable", change: "body" }),
      expect.objectContaining({ name: "removed", change: "removed" }),
      expect.objectContaining({ name: "added", change: "new" }),
      expect.objectContaining({ name: "carried", change: "moved" }),
    ]),
  )
  const answer = symbols.find((section) => section.name === "answer")
  expect(page.graph.relations).toContainEqual(
    expect.objectContaining({
      callerName: "stable",
      targetID: answer?.id,
      kind: "call",
      references: 1,
    }),
  )
  expect(answer?.baseSymbol?.signature).toContain("input: number")
  expect(answer?.headSymbol?.signature).toContain("input: string")
  expect(answer?.headSymbol?.edits).toBeUndefined()
  const marked = await producer.semantic(
    { comparisonID: comparison.identity.comparisonID, highlightSignatures: true },
    new AbortController().signal,
  )
  const updated = marked.sections.find((s) => s.id === answer?.id)
  if (updated?.kind !== "symbol") throw Error("Missing signature")
  for (const [symbol, expected] of [
    [updated.baseSymbol, "number"],
    [updated.headSymbol, "string"],
  ] as const) {
    expect(symbol?.edits?.map(([start, end]) => symbol.signature?.slice(start, end))).toEqual([
      expected,
    ])
  }
})

test("typed access-token defaults stay redacted in persisted and public symbol facts", async () => {
  const fixture = makeCodeReviewFixture({ roots, repositories })
  const canaries = ["typed-accessToken-canary-value", "typed-access_token-canary-value"]
  const sourceText = [
    `export function camel(accessToken: string = "${canaries[0]}") { return true }`,
    `export function snake(access_token: string = "${canaries[1]}") { return true }`,
    "",
  ].join("\n")
  writeFileSync(join(fixture.projectDirectory, "src/a.ts"), sourceText)
  git(fixture.projectDirectory, "add", "src/a.ts")
  git(fixture.projectDirectory, "commit", "-m", "typed access-token defaults")
  const artifact = git(fixture.projectDirectory, "rev-parse", "HEAD")
  fixture.repository.atomic((db) => {
    db.query("UPDATE runner_attempts SET artifact=? WHERE id=?").run(
      artifact,
      fixture.secondAttemptID,
    )
    db.query("UPDATE runner_nodes SET artifact=? WHERE plan_id=? AND task_id=?").run(
      artifact,
      fixture.planID,
      fixture.taskID,
    )
    db.query("UPDATE runner_plans SET artifact=? WHERE id=?").run(artifact, fixture.planID)
  })

  const signal = new AbortController().signal
  const comparison = await fixture.resolver.resolve(
    {
      taskID: fixture.taskID,
      mode: "attempt",
      attemptID: fixture.secondAttemptID,
    } as never,
    signal,
  )
  const source = fixture.resolver.sourceIdentity(comparison, "head", "src/a.ts")
  const producer = new CodeReviewSymbolProducer(fixture.resolver)
  const page = await producer.symbols({ source }, signal)
  expect(page.state).toBe("parsed")
  expect(page.symbols).toHaveLength(2)
  for (const canary of canaries) {
    expect(JSON.stringify(page.symbols)).not.toContain(canary)
    expect(JSON.stringify(producer.store.indexFacts(page.indexID))).not.toContain(canary)
  }
  expect(page.symbols.map((symbol) => symbol.signature)).toEqual([
    "export function camel(<redacted>)",
    "export function snake(<redacted>)",
  ])

  const storedRows = fixture.repository.read((db) =>
    db
      .query<{ symbol_json: string }, [string, string]>(
        `SELECT symbol_json FROM code_review_symbol_facts
         WHERE project_directory=? AND index_id=? ORDER BY ordinal`,
      )
      .all(fixture.projectDirectory, page.indexID),
  )
  expect(JSON.stringify(storedRows)).not.toContain(canaries[0]!)
  expect(JSON.stringify(storedRows)).not.toContain(canaries[1]!)
})

test("semantic coverage counts all changed files beyond the scan window", async () => {
  const fixture = makeCodeReviewFixture({ roots, repositories })
  for (let i = 0; i < 72; i++)
    writeFileSync(join(fixture.projectDirectory, `src/file${i}.ts`), "export function hello() {}")
  git(fixture.projectDirectory, "add", "src")
  git(fixture.projectDirectory, "commit", "-m", "large task")
  const artifact = git(fixture.projectDirectory, "rev-parse", "HEAD")
  fixture.repository.atomic((db) => {
    db.query("UPDATE runner_attempts SET artifact=? WHERE id=?").run(
      artifact,
      fixture.secondAttemptID,
    )
  })
  const signal = new AbortController().signal
  const comparison = await fixture.resolver.resolve(
    { taskID: fixture.taskID, mode: "attempt", attemptID: fixture.secondAttemptID } as never,
    signal,
  )
  const page = await new CodeReviewSymbolProducer(fixture.resolver).semantic(
    { comparisonID: comparison.identity.comparisonID },
    signal,
  )
  expect(comparison.changedCount).toBeGreaterThan(70)
  expect(page).toMatchObject({
    state: "fallback",
    analyzedFiles: 64,
    changedFiles: comparison.changedCount,
  })
  expect(page.graph.coverage).toBe("partial")
  expect(page.graph.reason).toContain(`skipped ${comparison.changedCount - 64} files`)
})

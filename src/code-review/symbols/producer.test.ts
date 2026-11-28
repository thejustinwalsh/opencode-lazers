import { afterEach, expect, test } from "bun:test"
import { Buffer } from "node:buffer"
import { rmSync } from "node:fs"
import { CodeReviewSymbolProducer } from "./producer.ts"
import { makeCodeReviewFixture, type CodeReviewFixtureResources } from "../analysis/test-fixture.ts"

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

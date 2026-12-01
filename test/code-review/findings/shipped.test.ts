import { afterEach, expect, test } from "bun:test"
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  git,
  type CodeReviewFixtureResources,
} from "../../../src/code-review/analysis/test-fixture.ts"
import { CodeReviewComparisonSchema } from "../../../src/code-review/contract.ts"
import { ReviewFindingsPageSchema } from "../../../src/code-review/findings/contract.ts"
import {
  ReviewFindingsReader,
  reviewFindingsReader,
} from "../../../src/code-review/findings/read.ts"
import { codeReviewFindingsSource } from "../../../src/code-review/findings/stream.ts"
import { openHostStream } from "../../../src/streams/host-source.ts"
import {
  addedCopy,
  complexityFile,
  createShippedFindingFixture,
  existingCopy,
  recordFallow,
  secretCanary,
} from "./fixture.ts"

const resources: CodeReviewFixtureResources = { repositories: [], roots: [] }
afterEach(() => {
  for (const repository of resources.repositories.splice(0)) repository.close()
  for (const root of resources.roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("actual shipped WASM findings share pinned paging with Architect, without credential text", async () => {
  const { fixture, comparison, base, head, read, call, architect } =
    await createShippedFindingFixture(resources)
  recordFallow(fixture, { base, head, legacy: true })
  writeFileSync(join(fixture.projectDirectory, "src/config.ts"), "// no secret in the worktree\n")
  const { comparisonID } = comparison.identity
  const first = await read({ limit: 1 })
  const rows = [...first.findings]
  expect(first.nextCursor).toBeString()
  // The same cursor can cross from the registered panel read to Architect.
  const architectPage = await architect({ comparisonID, cursor: first.nextCursor!, limit: 1 })
  expect(architectPage.content).not.toContain(secretCanary)
  const second = ReviewFindingsPageSchema.parse(architectPage.output)
  rows.push(...second.findings)
  for (let cursor = second.nextCursor; cursor;) {
    const page = await read({ cursor, limit: 2 })
    rows.push(...page.findings)
    cursor = page.nextCursor
  }
  expect(new Set(rows.map(({ id }) => id)).size).toBe(rows.length)
  expect(rows.find((row) => row.provider === "cccc")).toMatchObject({
    location: { source: { side: "head", path: complexityFile } },
    related: [{ source: { side: "base", path: complexityFile } }],
  })
  expect(rows.find((row) => row.provider === "jscpd")).toMatchObject({
    location: { source: { side: "head", path: addedCopy } },
    related: expect.arrayContaining([
      expect.objectContaining({ source: expect.objectContaining({ path: existingCopy }) }),
    ]),
  })
  expect(rows.find((row) => row.provider === "gitleaks")).toMatchObject({
    rule: "aws-access-token",
    location: { source: { side: "head", path: "src/config.ts" }, range: { startLine: 2 } },
  })
  expect(rows.filter(({ rule }) => rule === "secret.allow.inline")).toMatchObject([
    { location: { source: { path: "src/inline.ts" }, range: { startLine: 5 } } },
  ])
  expect(rows.find((row) => row.provider === "fallow")).toMatchObject({
    version: "unrecorded",
    auditAttribution: "introduced",
    severity: "warning",
    location: { source: { path: addedCopy } },
  })
  expect(JSON.stringify(rows)).not.toContain(secretCanary)
  expect(JSON.stringify(rows)).not.toContain("export const key")
  await expect(read({ cursor: `${first.nextCursor!.slice(0, -1)}x` })).rejects.toThrow(
    "Findings page expired",
  )
  await expect(read({ cursor: first.nextCursor!, provider: "fallow" })).rejects.toThrow(
    "Findings page expired",
  )
  await expect(call("findings", { comparisonID, sessionID: "ses-foreign" })).rejects.toThrow(
    "scope is unavailable",
  )
  await expect(call("findings", { comparisonID, side: "staged" })).rejects.toThrow()
})

test("Fallow cannot borrow a nearby receipt, and plan evidence keeps nonexclusive attribution", async () => {
  const { fixture, comparison, base, head, read, call } =
    await createShippedFindingFixture(resources)
  recordFallow(fixture, { base: fixture.base, head })
  recordFallow(fixture, { base, head, plan: true })
  expect(await read({ provider: "fallow" })).toMatchObject({
    providers: [{ state: "unavailable", reason: "no-exact-recording" }],
    findings: [],
  })
  const plan = CodeReviewComparisonSchema.parse({
    ...comparison,
    identity: {
      ...comparison.identity,
      mode: "plan",
      attemptID: null,
      comparisonID: "b".repeat(64),
    },
  })
  const taskIDs = [fixture.taskID, "98220263-d87e-41d2-a4c0-dbba473c5745"]
  const inventory = [addedCopy, existingCopy].map((path) => ({
    ...fixture.resolver.store.file(comparison.identity.comparisonID, "head", path)!,
    attributionTaskIDs: taskIDs,
  }))
  fixture.resolver.store.persist(plan, inventory, [])
  expect(
    await call("findings", { comparisonID: plan.identity.comparisonID, provider: "fallow" }),
  ).toMatchObject({
    providers: [{ state: "complete" }],
    findings: [
      {
        attributionTaskIDs: taskIDs,
        location: {
          taskIDs,
          source: { comparisonID: plan.identity.comparisonID, path: addedCopy },
        },
        related: [{ taskIDs, source: { path: existingCopy } }],
      },
    ],
  })
})

test("a recorded range after the last pinned line degrades to a file location", async () => {
  const { fixture, base, head, read } = await createShippedFindingFixture(resources)
  const text = git(fixture.projectDirectory, "show", `${head}:${addedCopy}`)
  recordFallow(fixture, { base, head, line: text.split("\n").length + 1 })
  expect(await read({ provider: "fallow" })).toMatchObject({
    providers: [{ state: "partial", reason: "incomplete-recording" }],
    findings: [{ location: { source: { path: addedCopy }, range: null } }],
  })
})

test("provider isolation distinguishes busy, empty, failed, and aborted work", async () => {
  const { fixture, comparison } = await createShippedFindingFixture(resources)
  const signal = new AbortController().signal
  const cancellation = new AbortController()
  const comparisonID = comparison.identity.comparisonID
  const barrier = Promise.withResolvers<void>()
  const reader = new ReviewFindingsReader(fixture.resolver, [
    {
      provider: "empty",
      version: "1",
      async read() {
        await barrier.promise
        return { state: "complete" }
      },
    },
    {
      provider: "failed",
      version: "1",
      read() {
        throw new Error(secretCanary)
      },
    },
  ])
  const first = reader.read({ comparisonID }, cancellation.signal)
  const second = reader.read({ comparisonID }, signal)
  expect(await reader.read({ comparisonID }, signal)).toMatchObject({
    providers: [{ state: "pending" }, { state: "pending" }],
    findings: [],
  })
  cancellation.abort()
  barrier.resolve()
  await expect(first).rejects.toThrow()
  const result = await second
  expect(result).toMatchObject({
    providers: [{ state: "complete" }, { state: "unavailable", reason: "analysis-failed" }],
    findings: [],
  })
  expect(JSON.stringify(result)).not.toContain(secretCanary)
})

test("the Changes host stream authorizes and reads the same findings page as Architect", async () => {
  const { fixture, comparison, architect } = await createShippedFindingFixture(resources)
  const comparisonID = comparison.identity.comparisonID
  const filter = { sessionID: "ses-findings", comparisonID, provider: "cccc" }
  const filterFor = (sessionID: string) =>
    codeReviewFindingsSource.authorize!(
      { ...filter, sessionID },
      {
        projectID: "project",
        projectDirectory: fixture.projectDirectory,
        projectIds: (id) => [id],
        assertRead: async (sessionID) => {
          if (sessionID !== filter.sessionID) throw new Error("denied")
        },
      },
    )
  await expect(filterFor("ses-foreign")).rejects.toThrow("denied")
  const stream = openHostStream(codeReviewFindingsSource, {
    filter: await filterFor(filter.sessionID),
    window: 1,
    runtime: { reviewFindings: reviewFindingsReader(fixture.resolver) },
  })
  try {
    await stream.ready()
    const [row] = stream.items
    const page = ReviewFindingsPageSchema.parse(row?.page)
    expect(page.findings.length).toBeGreaterThan(0)
    expect((await architect({ comparisonID, provider: "cccc" })).output).toEqual(page)
  } finally {
    stream.close()
  }
})

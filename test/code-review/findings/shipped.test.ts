import { afterEach, expect, test } from "bun:test"
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  git,
  type CodeReviewFixtureResources,
} from "../../../src/code-review/analysis/test-fixture.ts"
import { CodeReviewComparisonSchema } from "../../../src/code-review/contract.ts"
import { ReviewFindingsPageSchema } from "../../../src/code-review/findings/contract.ts"
import { FindingInventory } from "../../../src/code-review/findings/inventory.ts"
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
  expect(
    fixture.resolver.store.file(comparison.identity.comparisonID, "head", "preview.png"),
  ).toMatchObject({ kind: "binary" })
  recordFallow(fixture, { base, head, legacy: true })
  writeFileSync(join(fixture.projectDirectory, "src/config.ts"), "// no secret in the worktree\n")
  const { comparisonID } = comparison.identity
  const first = await read({ limit: 1 })
  const rows = [...first.findings]
  expect(
    first.providers.find(({ provider }) => provider === "tree-sitter-typescript"),
  ).toMatchObject({
    state: "complete",
  })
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
  const finding = (provider: string, rule: string) =>
    rows.find((row) => row.provider === provider && row.rule === rule)
  expect(finding("tree-sitter-typescript", "typescript.export-added")).toMatchObject({
    provenance: "syntax",
    location: { source: { side: "head", path: "src/index.ts" } },
  })
  expect(finding("tree-sitter-typescript", "typescript.export-removed")).toMatchObject({
    provenance: "syntax",
    location: { source: { side: "base", path: "src/index.ts" } },
  })
  expect(
    finding("tree-sitter-typescript", "typescript.declaration-shape-changed")?.version,
  ).toMatch(/^typescript-surface@2;/)
  expect(finding("lazers-test-comment", "test.strict-assertion-loosened")).toMatchObject({
    provenance: "heuristic",
  })
  expect(
    rows.find(
      (row) =>
        row.provider === "lazers-test-comment" &&
        row.rule === "comment.doc-restates-signature" &&
        row.location.source.path === "src/z-late.ts",
    ),
  ).toMatchObject({
    provenance: "heuristic",
  })
  expect(finding("lazers-test-comment", "test.paired-test-untouched")).toMatchObject({
    provenance: "heuristic",
  })
  expect(JSON.stringify(rows)).not.toContain(secretCanary)
  expect(JSON.stringify(rows)).not.toContain("export const key")
  expect(JSON.stringify(rows)).not.toContain("Shipping value number")
  expect(JSON.stringify(rows)).not.toContain("value: number")
  for (const finding of rows)
    for (const location of [finding.location].concat(
      Array.isArray(finding.related) ? finding.related : [],
    ))
      expect(
        fixture.resolver.store.file(comparisonID, location.source.side, location.source.path),
      ).toBeDefined()
  await expect(read({ cursor: `${first.nextCursor!.slice(0, -1)}x` })).rejects.toThrow(
    "Findings page expired",
  )
  await expect(read({ cursor: first.nextCursor!, provider: "fallow" })).rejects.toThrow(
    "Findings page expired",
  )
  const foreignID = "c".repeat(64)
  const foreign = CodeReviewComparisonSchema.parse({
    ...comparison,
    identity: {
      ...comparison.identity,
      mode: "plan",
      attemptID: null,
      comparisonID: foreignID,
    },
  })
  const pinnedPaths = (["base", "head"] as const).flatMap((side) => {
    const revision = side === "base" ? base : head
    const paths = new Set(
      git(fixture.projectDirectory, "ls-tree", "-r", "--name-only", revision).split("\n"),
    )
    return [...paths].flatMap((path) => {
      const file = fixture.resolver.store.file(comparisonID, side, path)
      return file ? [file] : []
    })
  })
  fixture.resolver.store.persist(foreign, pinnedPaths, [])
  await expect(
    call("findings", {
      comparisonID: foreignID,
      cursor: first.nextCursor!,
      limit: 1,
    }),
  ).rejects.toThrow("Findings page expired")
  await expect(call("findings", { comparisonID, sessionID: "ses-foreign" })).rejects.toThrow(
    "scope is unavailable",
  )
  await expect(call("findings", { comparisonID, side: "staged" })).rejects.toThrow()
})

test.each(["unreadable", "missing"])(
  "%s captured TypeScript input stays incomplete across Changes and Architect",
  async (fault) => {
    const { fixture, comparison, call, architect } = await createShippedFindingFixture(resources)
    const comparisonID = comparison.identity.comparisonID
    const captured = fixture.resolver.store.file(comparisonID, "head", "src/index.ts")
    expect(captured?.objectID).toBeString()
    fixture.repository.atomic((db) =>
      db
        .query(
          `${fault === "missing" ? "DELETE FROM code_review_files" : "UPDATE code_review_files SET object_id=?"}
         WHERE project_directory=? AND comparison_id=? AND side='head' AND path='src/index.ts'`,
        )
        .run(
          ...(fault === "missing" ? [] : [`sha256:${"f".repeat(64)}`]),
          fixture.projectDirectory,
          comparisonID,
        ),
    )
    const output = ReviewFindingsPageSchema.parse(
      await call("findings", { comparisonID, provider: "tree-sitter-typescript" }),
    )
    expect(output.providers).toMatchObject([
      { state: expect.stringMatching(/^(?:partial|unavailable)$/) },
    ])
    expect(output.findings).toEqual([])
    const architectOutput = ReviewFindingsPageSchema.parse(
      (await architect({ comparisonID, provider: "tree-sitter-typescript" })).output,
    )
    expect(architectOutput).toEqual(output)
    const filter = await codeReviewFindingsSource.authorize!(
      { sessionID: "ses-findings", comparisonID, provider: "tree-sitter-typescript" },
      {
        projectID: "project",
        projectDirectory: fixture.projectDirectory,
        projectIds: (id) => [id],
        assertRead: async () => {},
      },
    )
    const stream = openHostStream(codeReviewFindingsSource, {
      filter,
      window: 1,
      runtime: { reviewFindings: reviewFindingsReader(fixture.resolver) },
    })
    try {
      await stream.ready()
      const [row] = stream.items
      expect(ReviewFindingsPageSchema.parse(row?.page)).toEqual(output)
    } finally {
      stream.close()
    }
  },
)

test("registered TypeScript facts survive irrelevant rows and keep distinct compact facts private", async () => {
  const { fixture, comparison, read, architect } = await createShippedFindingFixture(resources, {
    compactSurface: true,
  })
  const { comparisonID } = comparison.identity
  const provider = "tree-sitter-typescript"
  const inventory = new FindingInventory(fixture.resolver, comparison)
  expect(inventory.paths("head", false)).toMatchObject({ complete: false })
  expect(inventory.paths("head", false).paths).not.toContain("src/index.ts")
  const baseline = await read({ provider })
  expect(baseline.providers).toMatchObject([{ state: "complete" }])
  const sameLine = (rule: string, path: string, line: number) =>
    baseline.findings.filter(
      ({ rule: actual, location }) =>
        actual === rule &&
        location.source.path === path &&
        location.range?.startLine === line &&
        location.range.endLine === line,
    )
  const subpaths = sameLine("typescript.entry-added", "package.json", 1)
  const declarations = sameLine("typescript.export-added", "src/index.ts", 3)
  expect(subpaths).toHaveLength(2)
  expect(declarations).toHaveLength(2)
  expect(new Set([...subpaths, ...declarations].map(({ id }) => id)).size).toBe(4)

  fixture.repository.atomic((db) =>
    db
      .query(
        `UPDATE code_review_files SET object_id=?
       WHERE project_directory=? AND comparison_id=? AND side='head' AND path='src/unchanged-00.ts'`,
      )
      .run(`sha256:${"f".repeat(64)}`, fixture.projectDirectory, comparisonID),
  )
  const filter = await codeReviewFindingsSource.authorize!(
    { sessionID: "ses-findings", comparisonID, provider },
    {
      projectID: "project",
      projectDirectory: fixture.projectDirectory,
      projectIds: (id) => [id],
      assertRead: async () => {},
    },
  )
  const stream = openHostStream(codeReviewFindingsSource, {
    filter,
    window: 1,
    runtime: { reviewFindings: reviewFindingsReader(fixture.resolver) },
  })
  try {
    await stream.ready()
    const page = ReviewFindingsPageSchema.parse(stream.items[0]?.page)
    expect(page.providers).toMatchObject([{ state: "partial" }])
    expect(page.findings).toEqual(baseline.findings)
    const other = await architect({ comparisonID, provider })
    expect(other.output).toEqual(page)
    for (const published of [JSON.stringify(page), other.content]) {
      expect(published).not.toMatch(/private-subpath|PrivateDeclaration|discriminator/)
    }
  } finally {
    stream.close()
  }
})

test("capped TypeScript inventory publishes same-manifest entry additions to Changes and lz-read-review", async () => {
  const { fixture, comparison, head, read, architect } = await createShippedFindingFixture(
    resources,
    {
      wideInventory: true,
      widePackageEntry: true,
    },
  )
  const { comparisonID } = comparison.identity
  const provider = "tree-sitter-typescript"
  const inventory = new FindingInventory(fixture.resolver, comparison).typeScriptPaths("head")
  const relevantPaths = git(fixture.projectDirectory, "ls-tree", "-r", "--name-only", head)
    .split("\n")
    .filter(
      (path) => path === "package.json" || path.endsWith("/package.json") || path.endsWith(".ts"),
    )
  expect(relevantPaths.length).toBeGreaterThan(1024)
  expect(inventory.files).toHaveLength(1024)
  expect(inventory.complete).toBe(false)
  expect(inventory.files.map(({ path }) => path)).toContain("src/entry.ts")

  const changesPage = await read({ provider })
  expect(changesPage.providers).toMatchObject([{ state: "partial" }])
  const entries = changesPage.findings.filter(({ rule }) => rule === "typescript.entry-added")
  expect(entries).toHaveLength(1)
  expect(entries[0]).toMatchObject({
    location: {
      source: { comparisonID, side: "head", path: "package.json" },
    },
  })

  const reviewPage = ReviewFindingsPageSchema.parse(
    (await architect({ comparisonID, provider })).output,
  )
  expect(reviewPage).toEqual(changesPage)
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

test("an aborted captured pinned read publishes no page and leaves the next comparison readable", async () => {
  const { fixture, comparison, base, head } = await createShippedFindingFixture(resources)
  const foreignID = "d".repeat(64)
  const foreign = CodeReviewComparisonSchema.parse({
    ...comparison,
    identity: {
      ...comparison.identity,
      mode: "plan",
      attemptID: null,
      comparisonID: foreignID,
    },
  })
  const files = (["base", "head"] as const).flatMap((side) => {
    const revision = side === "base" ? base : head
    return git(fixture.projectDirectory, "ls-tree", "-r", "--name-only", revision)
      .split("\n")
      .flatMap((path) => {
        const file = fixture.resolver.store.file(comparison.identity.comparisonID, side, path)
        return file ? [file] : []
      })
  })
  fixture.resolver.store.persist(foreign, files, [])
  const barrier = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  let block = true
  const readCaptured = fixture.resolver.structuralSourceText.bind(fixture.resolver)
  fixture.resolver.structuralSourceText = async (source, signal) => {
    const text = await readCaptured(source, signal)
    if (block) {
      entered.resolve()
      await barrier.promise
      block = false
    }
    return text
  }
  const reader = new ReviewFindingsReader(fixture.resolver, [
    {
      provider: "pinned-test",
      version: "1",
      async read(inventory, signal) {
        const source = await inventory.reader()("head", "src/index.ts", signal)
        if (source.status !== "present") return { state: "unavailable" as const }
        signal.throwIfAborted()
        const location = inventory.location("head", "src/index.ts", 1, 1)
        return location
          ? {
              state: "complete" as const,
              findings: Array.from({ length: 5 }, (_, index) => ({
                rule: "test.pinned-read",
                ...(index ? { rule: `test.pinned-read-${index}` } : {}),
                severity: "info" as const,
                provenance: "syntax" as const,
                summary: `Captured source was read (${index}).`,
                location,
                related: [],
              })),
            }
          : { state: "unavailable" as const }
      },
    },
  ])
  const cancellation = new AbortController()
  const cancelled = reader.read(
    { comparisonID: comparison.identity.comparisonID },
    cancellation.signal,
  )
  await entered.promise
  cancellation.abort()
  barrier.resolve()
  await expect(cancelled).rejects.toThrow()
  expect(Reflect.get(reader, "snapshots")).toHaveProperty("size", 0)
  const next = await reader.read(
    { comparisonID: foreignID, limit: 1 },
    new AbortController().signal,
  )
  expect(next.findings).toHaveLength(1)
  expect(next.nextCursor).toBeString()
  const retained = [next.findings[0]!]
  for (let cursor = next.nextCursor; cursor;) {
    const page = await reader.read(
      { comparisonID: foreignID, cursor, limit: 1 },
      new AbortController().signal,
    )
    retained.push(...page.findings)
    cursor = page.nextCursor
  }
  expect(retained).toHaveLength(5)
  expect(retained.every(({ location }) => location.source.comparisonID === foreignID)).toBe(true)
})

test("test/comment prioritizes late changed files and reports cap overflow", async () => {
  const { fixture, comparison, read } = await createShippedFindingFixture(resources, {
    wideInventory: true,
  })
  const inventory = new FindingInventory(fixture.resolver, comparison)
  expect(inventory.paths("head", false).paths).not.toContain("src/z-late.ts")
  expect(inventory.paths("head", true).paths).toContain("src/z-late.ts")
  const page = await read({ provider: "lazers-test-comment" })
  expect(page.providers).toMatchObject([{ state: "complete" }])
  expect(
    page.findings.find(
      (finding) =>
        finding.rule === "comment.doc-restates-signature" &&
        finding.location.source.path === "src/z-late.ts",
    ),
  ).toMatchObject({ provenance: "heuristic" })
  const overflow = await createShippedFindingFixture(resources, { overflowChanged: true })
  expect(
    await reviewFindingsReader(overflow.fixture.resolver).read(
      { comparisonID: overflow.comparison.identity.comparisonID, provider: "lazers-test-comment" },
      new AbortController().signal,
    ),
  ).toMatchObject({ providers: [{ state: "partial" }] })
  expect(comparison.identity.comparisonID).not.toBe(overflow.comparison.identity.comparisonID)
})

test("exact pinned moves preserve comments and conventional test identities", async () => {
  const { read, call } = await createShippedFindingFixture(resources, { moves: true })
  const page = await read({ provider: "lazers-test-comment" })
  expect(page.providers).toMatchObject([{ state: "complete" }])
  const rowsAt = (path: string) =>
    page.findings.filter(({ location }) => location.source.path === path)
  expect(rowsAt("src/relocated.ts")).toEqual([])
  expect(rowsAt("src/moved.test.ts")).toEqual([])
  expect(
    rowsAt("src/ambiguous.test.ts").filter(({ rule }) => rule.startsWith("test.paired-test-")),
  ).toEqual([])
  expect(rowsAt("src/ambiguous.spec.ts")).toEqual([])
  expect(rowsAt("src/relocated.test.ts")).toMatchObject([
    {
      rule: "test.paired-test-changed",
      location: { source: { side: "head" } },
      related: [
        { source: { side: "head", path: "src/relocated.ts" } },
        { source: { side: "base", path: "src/moved.ts" } },
      ],
    },
  ])
  const paired = rowsAt("src/another.test.ts")
  expect(paired).toMatchObject([
    {
      rule: "test.paired-test-untouched",
      related: [
        { source: { side: "head", path: "src/rebased-path.ts" } },
        { source: { side: "base", path: "src/another.ts" } },
      ],
    },
  ])
  for (const { source, range } of [paired[0]!.location, ...paired[0]!.related]) {
    expect(range).toEqual({ startLine: 1, endLine: 1 })
    expect(await call("source", { source, ...range })).toMatchObject({
      source,
      startLine: 1,
      endLine: 1,
      lineCount: 1,
      text: source.path.endsWith(".test.ts")
        ? "test('another', () => { expect(another).toBe(12) })\n"
        : "export const another = 12\n",
    })
  }
})

test("a missing captured base object does not turn comments or pairs into additions", async () => {
  const { fixture, comparison, read } = await createShippedFindingFixture(resources, {
    moves: true,
  })
  fixture.repository.atomic((db) =>
    db
      .query(
        `UPDATE code_review_files SET object_id=NULL
       WHERE project_directory=? AND comparison_id=? AND side='base' AND path='src/shipping.ts'`,
      )
      .run(fixture.projectDirectory, comparison.identity.comparisonID),
  )
  const page = await read({ provider: "lazers-test-comment" })
  expect(page.providers).toMatchObject([{ state: "partial" }])
  expect(
    page.findings.filter(
      ({ location, rule }) =>
        location.source.path === complexityFile ||
        (rule.startsWith("test.paired-test-") && location.source.path === "src/shipping.test.ts"),
    ),
  ).toEqual([])
})

test("the Changes host stream authorizes and reads the same findings page as Architect", async () => {
  const { fixture, comparison, architect } = await createShippedFindingFixture(resources)
  const comparisonID = comparison.identity.comparisonID
  const filter = { sessionID: "ses-findings", comparisonID, provider: "tree-sitter-typescript" }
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
    expect(page.findings.map(({ rule }) => rule)).toEqual(
      expect.arrayContaining([
        "typescript.export-added",
        "typescript.export-removed",
        "typescript.declaration-shape-changed",
      ]),
    )
    expect((await architect({ comparisonID, provider: "tree-sitter-typescript" })).output).toEqual(
      page,
    )
  } finally {
    stream.close()
  }
  const wide = await createShippedFindingFixture(resources, { wideInventory: true })
  const wideComparisonID = wide.comparison.identity.comparisonID
  const commentFilter = await codeReviewFindingsSource.authorize!(
    {
      ...filter,
      comparisonID: wideComparisonID,
      provider: "lazers-test-comment",
    },
    {
      projectID: "project",
      projectDirectory: wide.fixture.projectDirectory,
      projectIds: (id) => [id],
      assertRead: async () => {},
    },
  )
  const commentStream = openHostStream(codeReviewFindingsSource, {
    filter: commentFilter,
    window: 1,
    runtime: { reviewFindings: reviewFindingsReader(wide.fixture.resolver) },
  })
  try {
    await commentStream.ready()
    const [row] = commentStream.items
    const page = ReviewFindingsPageSchema.parse(row?.page)
    expect(page.findings.map(({ rule }) => rule)).toEqual(
      expect.arrayContaining(["test.strict-assertion-loosened", "comment.doc-restates-signature"]),
    )
    const lateComment = page.findings.find(
      ({ rule, location }) =>
        rule === "comment.doc-restates-signature" && location.source.path === "src/z-late.ts",
    )
    expect(lateComment).toMatchObject({
      location: { source: { side: "head", path: "src/z-late.ts" } },
    })
    const architectPage = ReviewFindingsPageSchema.parse(
      (
        await wide.architect({
          comparisonID: wideComparisonID,
          provider: "lazers-test-comment",
        })
      ).output,
    )
    expect(architectPage).toEqual(page)
    expect(architectPage.findings.find(({ id }) => id === lateComment?.id)).toEqual(lateComment)
    expect(JSON.stringify(page)).not.toContain("Shipping value number")
    expect(JSON.stringify(architectPage)).not.toContain("value: number")
  } finally {
    commentStream.close()
  }
})

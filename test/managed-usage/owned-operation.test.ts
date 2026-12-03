import { expect, test } from "bun:test"
import { fixture } from "../gambits/delivery/fixture.ts"
import { nativeMeasurements } from "../gambits/evaluation/economics.fixture.ts"
import { quoteIndex } from "../gambits/evaluation/prices.fixture.ts"
import { ensureTranscriptMetaSchema } from "../../src/transcript-meta/schema.ts"
import { readOwnedOperation, type OwnedOperation } from "../../src/managed-usage/owned-operation.ts"
import { valueOwnedOperation } from "../../src/models/operation-valuation.ts"
import { activeSpanUnion } from "../../src/trajectory/operation-effort.ts"
import { transcriptMeasurement } from "../../src/transcript-meta/measurements.ts"

test("Code Mode coverage uses pinned toolCalls metadata, never program text or inferred nested ownership", () => {
  const project = (calls: unknown) =>
    transcriptMeasurement(
      {
        id: "assistant",
        type: "assistant",
        content: [
          {
            type: "tool",
            name: "execute",
            state: { status: "completed", metadata: { toolCalls: calls } },
          },
        ],
      },
      0,
    )!
  expect(
    project([{ tool: "lz-get-task", status: "completed", input: { secret: "never persisted" } }])
      .unownedWork,
  ).toBe(false)
  expect(project([{ tool: "functions.webfetch", status: "completed" }]).unownedWork).toBe(false)
  expect(project([{ tool: "lz-local-ask", status: "completed" }]).unownedWork).toBe(true)
  expect(project([{ tool: "lz-get-task", status: "running" }]).unownedWork).toBe(true)
  expect(project(undefined).unownedWork).toBe(true)
  expect(
    JSON.stringify(
      project([{ tool: "lz-get-task", status: "completed", input: { secret: "never persisted" } }]),
    ),
  ).not.toContain("never persisted")
})

test("exclusive operation identity is an owning creation/input binding, not a timestamp or general reassociation", async () => {
  const f = await fixture()
  ensureTranscriptMetaSchema(f.repository)
  nativeMeasurements(f.repository, "operation", "owned-input", { input: 10, duration: 20 })
  const operation: OwnedOperation = {
    id: "operation",
    sessionID: "operation",
    inputID: "owned-input",
    directory: f.root,
    creationConfirmed: true,
    settled: true,
    route: { providerID: "exact", modelID: "worker", variant: "high" },
  }
  const read = (patch: Partial<OwnedOperation> = {}) =>
    f.repository.read((db) => readOwnedOperation(db, f.root, { ...operation, ...patch }))
  expect(read().issues).toEqual([])
  expect(read({ creationConfirmed: false }).issues).toContain(
    "Owning creation/input is not settled.",
  )
  expect(read({ inputID: "foreign-input" }).issues).toContain(
    "Shared, reused or missing operation input history.",
  )
  expect(read({ route: null }).issues).toContain("Missing or changed exact operation route.")
  expect(read({ directory: `${f.root}/other-worktree` }).issues).toContain(
    "Missing or changed operation worktree identity.",
  )
  const valued = await valueOwnedOperation(
    read(),
    async () => ({ index: quoteIndex(), freshness: "current" }),
    new AbortController().signal,
  )
  expect(valued).toMatchObject({ money: 14, effort: 20 })
  expect(JSON.stringify(valued.source)).not.toContain("not retained")
  const unavailable = await valueOwnedOperation(
    read(),
    async () => {
      throw new Error("no price source")
    },
    new AbortController().signal,
  )
  expect(unavailable).toMatchObject({ money: null, effort: 20 })
})

test("source metadata replacement preserves absent categories and rejects known auxiliary and shared coverage gaps", async () => {
  const f = await fixture()
  ensureTranscriptMetaSchema(f.repository)
  const operation: OwnedOperation = {
    id: "operation",
    sessionID: "operation",
    inputID: "owned-input",
    directory: f.root,
    creationConfirmed: true,
    settled: true,
    route: { providerID: "exact", modelID: "worker", variant: "high" },
  }
  for (const issue of [
    { missing: true },
    { shared: true },
    { auxiliary: 10 },
    { retry: true },
    { failed: true },
  ]) {
    nativeMeasurements(f.repository, "operation", "owned-input", {
      input: 10,
      duration: 20,
      ...issue,
    })
    const read = f.repository.read((db) => readOwnedOperation(db, f.root, operation))
    expect(read.issues.length).toBeGreaterThan(0)
    const valued = await valueOwnedOperation(
      read,
      async () => ({ index: quoteIndex(), freshness: "current" }),
      new AbortController().signal,
    )
    expect(valued).toMatchObject({ money: null, effort: null })
  }
})

test("active elapsed effort unions overlap, never adds nested tool/check time or substitutes missing spans with zero", () => {
  expect(
    activeSpanUnion([
      { startedAt: 0, endedAt: 10 },
      { startedAt: 5, endedAt: 15 },
      { startedAt: 7, endedAt: 8 },
      { startedAt: 30, endedAt: 40 },
    ]),
  ).toBe(25)
  expect(activeSpanUnion([])).toBeNull()
  expect(activeSpanUnion([{ startedAt: 0, endedAt: null }])).toBeNull()
  expect(activeSpanUnion([{ startedAt: 10, endedAt: 9 }])).toBeNull()
  expect(activeSpanUnion([{ startedAt: 0, endedAt: 0 }])).toBe(0)
})

test("native parent-report generations are measured only when their entire history belongs to saved child bindings", async () => {
  const f = await fixture()
  ensureTranscriptMetaSchema(f.repository)
  const operation: OwnedOperation = {
    id: "reports",
    sessionID: "report-parent",
    inputID: "",
    directory: f.root,
    creationConfirmed: false,
    settled: true,
    route: null,
    reportChildren: ["child-a", "child-b"],
  }
  const read = () => f.repository.read((db) => readOwnedOperation(db, f.root, operation))
  nativeMeasurements(f.repository, operation.sessionID, "reports", {
    input: 2,
    duration: 4,
    reportChildren: operation.reportChildren,
    parentID: null,
  })
  expect(read().issues).toEqual([])
  expect(
    await valueOwnedOperation(
      read(),
      async () => ({ index: quoteIndex(), freshness: "current" }),
      new AbortController().signal,
    ),
  ).toMatchObject({ money: 12, effort: 8 })
  const claude = read()
  claude.coverage.native!.agent = "architect"
  for (const message of claude.messages.filter((message) => message.type === "assistant")) {
    message.route = { providerID: "anthropic", modelID: "claude-opus", variant: null }
    message.categories!.cacheWrite = { tokens: 40, status: "observed" }
  }
  expect(
    await valueOwnedOperation(
      claude,
      async () => {
        throw new Error("no tier-specific quotation")
      },
      new AbortController().signal,
    ),
  ).toMatchObject({
    money: null,
    effort: 8,
    source: { issues: [expect.stringContaining("retention-tier")] },
  })
  nativeMeasurements(f.repository, operation.sessionID, "reports", {
    input: 2,
    duration: 4,
    reportChildren: ["child-a"],
    parentID: null,
  })
  expect(read().issues).toContain("An owning child's native parent report is missing or pending.")
  nativeMeasurements(f.repository, operation.sessionID, "reports", {
    input: 2,
    duration: 4,
    reportChildren: operation.reportChildren,
    parentID: null,
    shared: true,
  })
  expect(read().issues).toContain("Parent history is shared with unowned inputs or child reports.")
})

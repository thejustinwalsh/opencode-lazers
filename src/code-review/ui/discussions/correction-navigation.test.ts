import { expect, test } from "bun:test"
import {
  findCorrectiveIntegration,
  navigateToCorrectiveIntegration,
} from "./correction-navigation.ts"
import type { ReviewIntegrationsTransport } from "../integrations/transport.ts"
import type { CodeReviewIntegration } from "../../integrations/contract.ts"

const integration = (id: string, lineage: CodeReviewIntegration["lineage"]) =>
  ({
    id,
    target: { id: "target", projectID: "project" },
    lineage,
    targetBeforeRevision: "a".repeat(40),
    targetAfterRevision: "b".repeat(40),
  }) as CodeReviewIntegration

function transport(entries: CodeReviewIntegration[], available?: Set<string>) {
  const calls: string[] = []
  const resolved = available ?? new Set(entries.at(-1) ? [entries.at(-1)!.id] : [])
  const selected = {
    list: async (_taskID: string, cursor: { createdAt: number; integrationID: string } | null) => ({
      integrations: cursor ? entries.slice(1) : entries.slice(0, 1),
      nextCursor:
        !cursor && entries.length > 1 ? { createdAt: 1, integrationID: entries[0]!.id } : null,
    }),
    resolve: async (_taskID: string, integrationID: string) => {
      calls.push(integrationID)
      return {
        integration: entries.find((entry) => entry.id === integrationID)!,
        comparison: { available: resolved.has(integrationID) },
      }
    },
  } as unknown as ReviewIntegrationsTransport
  return { selected, calls }
}

test("corrective navigation pages lineage until it resolves a proven actual landing", async () => {
  const entries = [
    integration("legacy", "uncertain"),
    integration("first", "proven"),
    integration("latest", "proven"),
  ]
  const fixture = transport(entries, new Set(["latest"]))
  const result = await findCorrectiveIntegration({
    transport: fixture.selected,
    taskID: "correction-task",
    signal: new AbortController().signal,
  })

  expect(result).toMatchObject({
    status: "available",
    result: { integration: { id: "latest" } },
  })
  expect(fixture.calls).toEqual(["latest"])
})

test("corrective navigation falls back to the newest earlier available landing", async () => {
  const entries = [integration("first", "proven"), integration("latest", "proven")]
  const fixture = transport(entries, new Set(["first"]))
  const result = await findCorrectiveIntegration({
    transport: fixture.selected,
    taskID: "correction-task",
    signal: new AbortController().signal,
  })

  expect(result).toMatchObject({
    status: "available",
    result: { integration: { id: "first" } },
  })
  expect(fixture.calls).toEqual(["latest", "first"])
})

test("corrective navigation refuses uncertain-only and unavailable target ranges", async () => {
  const uncertain = transport([integration("legacy", "uncertain")])
  await expect(
    findCorrectiveIntegration({
      transport: uncertain.selected,
      taskID: "correction-task",
      signal: new AbortController().signal,
    }),
  ).resolves.toEqual({ status: "no-proven-integration" })
  const unavailable = transport([integration("landed", "proven")], new Set())
  await expect(
    findCorrectiveIntegration({
      transport: unavailable.selected,
      taskID: "correction-task",
      signal: new AbortController().signal,
    }),
  ).resolves.toEqual({ status: "comparison-unavailable" })
})

test("corrective navigation opens the exact actual comparison and pinned discussion", async () => {
  const landed = integration("landed", "proven")
  const target = {
    identity: { mode: "attempt", comparisonID: "c".repeat(64) },
    taskReference: "LZ-2",
    available: true,
  }
  const transport = {
    list: async () => ({ integrations: [landed], nextCursor: null }),
    resolve: async () => ({ integration: landed, comparison: target }),
  } as unknown as ReviewIntegrationsTransport
  let opened: unknown

  const notice = await navigateToCorrectiveIntegration({
    transport,
    taskID: "correction-task",
    projectDirectory: "/project",
    threadID: "thread",
    signal: new AbortController().signal,
    openReview: (request) => {
      opened = request
    },
  })

  expect(notice).toBeUndefined()
  expect(opened).toEqual({
    projectDirectory: "/project",
    taskID: "correction-task",
    reference: "LZ-2",
    request: { mode: "attempt", comparisonID: "c".repeat(64) },
    comparisonID: "c".repeat(64),
    threadID: "thread",
    pinned: true,
  })
})

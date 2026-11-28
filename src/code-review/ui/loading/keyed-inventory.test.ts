import { describe, expect, test } from "bun:test"
import { frameSize, writeFrame } from "../../../streams/frame.ts"
import type { StreamsTransport } from "../../../streams/gui.ts"
import { codeReviewFileColumns } from "../../../streams/sources/code-review-ref.ts"
import { readExactInventoryRow } from "./keyed-inventory.ts"

const comparisonID = "a".repeat(64)
const path = "src/file.ts"
const sessionID = "11111111-1111-4111-8111-111111111111"

function frame(row: Record<string, unknown>) {
  const values = Object.keys(codeReviewFileColumns).map((key) => row[key] ?? null)
  const bytes = new ArrayBuffer(frameSize(codeReviewFileColumns, [values]))
  writeFrame(bytes, 0, codeReviewFileColumns, { revision: 1, count: 1, before: 0, after: 0 }, [
    values,
  ])
  return Buffer.from(bytes).toString("base64")
}

function transport(row: Record<string, unknown>) {
  const opened: unknown[] = []
  let closed = 0
  const streams = {
    async open(input: unknown) {
      opened.push(input)
      return { data: frame(row) }
    },
    async close() {
      closed++
    },
  } as unknown as StreamsTransport
  return { streams, opened, closed: () => closed }
}

const inventoryRow = (overrides: Record<string, unknown> = {}) => ({
  comparison_id: comparisonID,
  side: "base",
  path,
  mode: "100644",
  object_id: "1".repeat(40),
  size: 1,
  kind: "text",
  status: "modified",
  changed: true,
  hunks: "[]",
  attribution_task_ids: "[]",
  ...overrides,
})

describe("readExactInventoryRow", () => {
  test("seeks one exact key, returns present rows, and closes the stream", async () => {
    const fake = transport(inventoryRow())
    const result = await readExactInventoryRow(
      fake.streams,
      { comparisonID, side: "base", path, sessionID },
      new AbortController().signal,
    )
    expect(result.status).toBe("present")
    expect(fake.opened[0]).toMatchObject({
      source: "codeReview.files",
      window: 1,
      order: "path",
      anchor: { key: [comparisonID, "base", path], place: "start" },
      filter: {
        comparisonID,
        side: "base",
        scope: { kind: "session", sessionID },
      },
    })
    expect(fake.closed()).toBe(1)
  })

  test("only an explicit absent row proves absence", async () => {
    const fake = transport(inventoryRow({ kind: "absent", object_id: null }))
    const result = await readExactInventoryRow(
      fake.streams,
      { comparisonID, side: "base", path, sessionID },
      new AbortController().signal,
    )
    expect(result.status).toBe("absent")
    expect(fake.closed()).toBe(1)
  })

  test("a neighboring or malformed row is unavailable, not absent", async () => {
    const fake = transport(inventoryRow({ path: "src/neighbor.ts" }))
    const result = await readExactInventoryRow(
      fake.streams,
      { comparisonID, side: "base", path, sessionID },
      new AbortController().signal,
    )
    expect(result).toMatchObject({ status: "unavailable" })
    expect(fake.closed()).toBe(1)

    const malformed = transport(inventoryRow({ kind: "absent", object_id: "1".repeat(40) }))
    expect(
      await readExactInventoryRow(
        malformed.streams,
        { comparisonID, side: "base", path, sessionID },
        new AbortController().signal,
      ),
    ).toMatchObject({ status: "unavailable" })
  })
})

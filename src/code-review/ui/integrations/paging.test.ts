import { expect, test } from "bun:test"
import type { CodeReviewIntegration } from "../../integrations/contract.ts"
import type { ReviewIntegrationsTransport } from "./transport.ts"
import { loadIntegrationPage, mergeIntegrationPage } from "./paging.ts"

const row = (id: string) => ({ id }) as CodeReviewIntegration
const cursor = { createdAt: 1, integrationID: "cursor" }
const signal = new AbortController().signal

test("integration pages append unique rows and preserve prior order", () => {
  expect(
    mergeIntegrationPage([row("first")], [row("first"), row("second"), row("second")]),
  ).toEqual([row("first"), row("second")])
})

test("integration page results are discarded when their task selection becomes stale", async () => {
  const transport = {
    list: async () => ({ integrations: [row("later")], nextCursor: null }),
  } as unknown as ReviewIntegrationsTransport

  await expect(
    loadIntegrationPage({
      transport,
      taskID: "task",
      cursor,
      signal,
      isCurrent: () => false,
      existing: () => [],
    }),
  ).resolves.toEqual({ status: "stale" })
})

test("integration page errors remain visible to the caller", async () => {
  const transport = {
    list: async () => {
      throw new Error("page unavailable")
    },
  } as unknown as ReviewIntegrationsTransport

  await expect(
    loadIntegrationPage({
      transport,
      taskID: "task",
      cursor,
      signal,
      isCurrent: () => true,
      existing: () => [],
    }),
  ).resolves.toEqual({ status: "error", message: "page unavailable" })
})

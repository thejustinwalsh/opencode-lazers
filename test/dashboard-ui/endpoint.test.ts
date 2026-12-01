import { expect, test } from "bun:test"
import { createDashboardContext } from "../../src/dashboard/context.ts"

test("scope negotiation uses the selected endpoint and rejects its replacement", async () => {
  let directory = "/loaded"
  let resolve!: (scope: never) => void
  const pending = new Promise<never>((done) => {
    resolve = done
  })
  const calls: unknown[] = []
  const client = {
    rpc: () => ({
      operatorScope: (_input: unknown, options: unknown) => {
        calls.push(options)
        return pending
      },
    }),
  }
  const binding = createDashboardContext({
    client: () => client as never,
    signal: new AbortController().signal,
    observationDirectory: () => directory,
    preferences: { split: 55, selected: "", detailOpen: false, detailSize: 0.4, flow: null },
  })
  const request = binding.scope()
  expect(calls).toEqual([{ signal: expect.any(AbortSignal), location: { directory: "/loaded" } }])
  directory = "/replacement"
  resolve({} as never)
  await expect(request).rejects.toThrow("server connection changed")
})

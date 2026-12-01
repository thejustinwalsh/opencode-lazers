import { expect, test } from "bun:test"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { Effect, Logger } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { coreStartupFixture } from "./fixture.ts"

test.each([
  ["LAZERS host session fold failed", Effect.logWarning, false],
  ["LAZERS transcript metadata fold failed", Effect.logWarning, false],
  ["LAZERS task effort fold failed", Effect.logWarning, false],
  ["LAZERS model price-source policy projection failed", Effect.logWarning, false],
  ["LAZERS scheduler reconciliation failed", Effect.logError, false],
  ["LAZERS scheduler reconciliation failed", Effect.logError, true],
] as const)("captures %s from Effect (%p, stderr: %p)", async (message, log, stderr) => {
  const fixture = coreStartupFixture()
  try {
    await Effect.runPromise(
      log(message, { error: "diagnostic positive control" }).pipe(
        Effect.provideService(Logger.LogToStderr, stderr),
      ),
    )
    expect(() => fixture.assertNoStartupDiagnostics()).toThrow(message)
  } finally {
    fixture.restore()
  }
})

test("startup fakes leave unrelated discovery and client requests unchanged", async () => {
  const root = mkdtempSync(join(tmpdir(), "lazers-startup-discovery-"))
  const fixture = coreStartupFixture()
  try {
    const options = { file: join(root, "missing.json"), version: "unrelated" }
    const baseUrl = "http://unrelated-client.invalid"
    const server = { pid: 1, version: "unrelated", urls: [baseUrl], paths: { tmp: root } }
    const requests: string[] = []
    const client = OpenCode.make({
      baseUrl,
      fetch: Object.assign(
        async (request: Parameters<typeof fetch>[0]) => {
          requests.push(new Request(request).url)
          return Response.json(server)
        },
        { preconnect: fetch.preconnect },
      ),
    })
    expect(await Service.discover(options)).toBeUndefined()
    expect(await client.server.info()).toEqual(server)
    expect(requests).toEqual([`${baseUrl}/api/info`])
    expect(fixture.calls).toEqual({
      sessionList: 0,
      inboxList: 0,
      messageList: 0,
      pricePolicyRead: 0,
    })
  } finally {
    fixture.restore()
    rmSync(root, { recursive: true, force: true })
  }
})

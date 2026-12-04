import { expect, test } from "bun:test"

test("Builder admission, queued-input cancellation and result reads use the public pinned native SDK", async () => {
  const process = Bun.spawn(["bun", new URL("./native.fixture.ts", import.meta.url).pathname], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ])
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
  expect(JSON.parse(stdout)).toMatchObject({
    nativePrompt: true,
    nativeReply: true,
    nativeInitialization: true,
    lostAcknowledgementRecovered: true,
    scriptedCalls: 7,
    unpromptedCreationResumed: true,
    nativeSourceTool: true,
    nativeSupplement: true,
    nativeExactVariant: true,
    rejectedCreationReleased: true,
    nativeOperationAccounting: true,
    nativeReportAccounting: true,
    nativeOutcomeAccounting: true,
    nativeReviewAccounting: true,
    totalScriptedRequests: 13,
  })
})

import { expect, test } from "bun:test"

test("lede refreshes responsive metrics and cancels pending font work", async () => {
  // Keep the synthetic canvas/font environment out of other DOM tests.
  const child = Bun.spawn(
    [process.execPath, new URL("./lede.probe.ts", import.meta.url).pathname],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
  expect(exit, stderr).toBe(0)
})

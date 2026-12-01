import { expect, test } from "bun:test"

test("production Dashboard tabs fit the native dialog in Chromium", async () => {
  const probe = Bun.spawn([process.execPath, "test/dashboard-shell/browser-probe.ts", "--live"], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, status] = await Promise.all([
    new Response(probe.stdout).text(),
    new Response(probe.stderr).text(),
    probe.exited,
  ])
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" })
  expect(stdout.match(/"baseline":false/g)).toHaveLength(5)
})

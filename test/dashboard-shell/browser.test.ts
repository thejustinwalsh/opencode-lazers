import { expect, test } from "bun:test"

test("native-shaped Chromium dashboard geometry", async () => {
  const process = Bun.spawn(["bun", "test/dashboard-shell/browser-probe.ts"], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, status] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ])
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" })
  expect(stdout.match(/"baseline":false/g)).toHaveLength(5)
})

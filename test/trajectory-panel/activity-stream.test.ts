import { expect, test } from "bun:test"

test("trajectory reacts to validated current activity and disposes its streams", async () => {
  const child = Bun.spawn(
    [process.execPath, "--conditions=browser", "test/trajectory-panel/activity-probe.ts"],
    { stdout: "pipe", stderr: "pipe" },
  )
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  expect({ exit, stdout, stderr }).toEqual({ exit: 0, stdout: "", stderr: "" })
})

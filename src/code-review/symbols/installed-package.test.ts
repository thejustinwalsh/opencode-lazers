import { expect, test } from "bun:test"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../../../", import.meta.url))

test("release tarball runs the installed symbol and section probes", async () => {
  const child = Bun.spawn(["bun", "run", "code-review:package:verify"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  const output = stdout + stderr
  expect(exitCode, output).toBe(0)
  expect(output).toContain("Installed Review producer probes passed")
}, 120_000)

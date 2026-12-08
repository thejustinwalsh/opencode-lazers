import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runningPipeDirectories, stockShellWorkingDirectories } from "./stock-shell-directories.ts"

test.skipIf(process.platform === "win32")(
  "an unstarted daemon is quiet but an incomplete or incompatible registration holds cleanup",
  async () => {
    const state = await mkdtemp(join(tmpdir(), "lazers-shell-test-"))
    try {
      expect(await stockShellWorkingDirectories(state)).toEqual([])
      const daemon = join(state, "pty", "booting")
      await mkdir(daemon, { recursive: true, mode: 0o700 })
      await expect(stockShellWorkingDirectories(state)).rejects.toThrow("service.json")
      await writeFile(join(daemon, "service.json"), JSON.stringify({ protocol: 8 }), {
        mode: 0o600,
      })
      await expect(stockShellWorkingDirectories(state)).rejects.toThrow(
        "Unsupported OpenCode daemon registration",
      )
    } finally {
      await rm(state, { recursive: true, force: true })
    }
  },
)

test("a mixed daemon inventory holds each running cwd and rejects an unknown lifecycle", () => {
  const cwd = join(tmpdir(), "landed-review")
  const pipe = (status: string) => ({ mode: "pipe", cwd, lifecycle: { status } })
  const inventory = (...statuses: string[]) => ({
    type: "processes",
    processes: statuses.map(pipe),
  })
  expect(runningPipeDirectories(inventory("exited", "running", "failed"))).toEqual([cwd])
  expect(() => runningPipeDirectories(inventory("exited", "suspended"))).toThrow("Malformed")
})

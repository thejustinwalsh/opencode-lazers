import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

test("pinned native worktree inherits current canonical definitions on the same managed session", async () => {
  const root = mkdtempSync(join(tmpdir(), "lazers-worker-definition-"))
  try {
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "worker-definition.fixture.ts"), root],
      {
        env: {
          PATH: process.env.PATH,
          TMPDIR: process.env.TMPDIR,
          HOME: root,
          XDG_DATA_HOME: join(root, "data"),
          XDG_CACHE_HOME: join(root, "cache"),
          XDG_CONFIG_HOME: join(root, "config"),
          XDG_STATE_HOME: join(root, "state"),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const deadline = setTimeout(() => child.kill(), 50_000)
    try {
      const [exit, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect({ exit, stdout, stderr }).toMatchObject({
        exit: 0,
        stdout: expect.stringContaining("PASS automatic native worktree inheritance"),
      })
    } finally {
      clearTimeout(deadline)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

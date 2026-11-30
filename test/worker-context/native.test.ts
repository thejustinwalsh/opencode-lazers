import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { git } from "../../src/runner/artifacts.ts"

test("pinned native scope entry delivery preserves user entries and reaches the next real step", async () => {
  const root = mkdtempSync(join(tmpdir(), "worker-context-native-"))
  for (const leaf of ["data", "cache", "config"]) mkdirSync(join(root, leaf))
  const project = join(root, "project")
  mkdirSync(project)
  git(project, ["init", "--initial-branch=main"])
  git(project, ["commit", "--allow-empty", "-m", "test: establish native worktree base"])
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "native.fixture.ts"), root], {
    env: {
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR,
      HOME: root,
      XDG_DATA_HOME: join(root, "data"),
      XDG_CACHE_HOME: join(root, "cache"),
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_STATE_HOME: join(root, "data"),
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const deadline = setTimeout(() => child.kill(), 60_000)
  try {
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ exit, stderr, stdout }).toMatchObject({
      exit: 0,
      stdout: expect.stringContaining("PASS native initial entry"),
    })
  } finally {
    clearTimeout(deadline)
    child.kill()
    await child.exited
    rmSync(root, { recursive: true, force: true })
  }
})

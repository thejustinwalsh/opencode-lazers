import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

test("pinned native host preserves old generation attribution and switches only the next owned generation", async () => {
  const root = mkdtempSync(join(tmpdir(), "lazers-native-model-change-"))
  for (const leaf of ["data", "cache", "config"]) mkdirSync(join(root, leaf))
  try {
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
    const deadline = setTimeout(() => child.kill(), 30_000)
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    clearTimeout(deadline)
    expect({ exit, stdout, stderr }).toMatchObject({
      exit: 0,
      stdout: expect.stringContaining("PASS native same-session"),
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

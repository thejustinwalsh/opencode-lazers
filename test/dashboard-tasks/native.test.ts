import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { runOwnedTestProcess } from "../../src/audit/wasm/owned-test-process.ts"

test("pinned native Dashboard Start uses explicit source, owner recovery and durable worktree effects", async () => {
  const root = mkdtempSync(join(tmpdir(), "lazers-dashboard-tasks-native-"))
  try {
    const result = await runOwnedTestProcess(
      [process.execPath, join(import.meta.dir, "native.fixture.ts"), root],
      {
        timeoutMs: 110_000,
        env: {
          PATH: process.env.PATH,
          TMPDIR: process.env.TMPDIR,
          HOME: root,
          XDG_DATA_HOME: join(root, "data"),
          XDG_CACHE_HOME: join(root, "cache"),
          XDG_CONFIG_HOME: join(root, "config"),
          XDG_STATE_HOME: join(root, "state"),
        },
      },
    )
    expect(result).toMatchObject({
      exitCode: 0,
      stdout: expect.stringContaining("PASS native sessionless source choice"),
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

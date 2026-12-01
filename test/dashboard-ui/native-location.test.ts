import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { runOwnedTestProcess } from "../../src/audit/wasm/owned-test-process.ts"

test("pinned native location shutdown and inventory are observable without addressing the location", async () => {
  const root = mkdtempSync(join(tmpdir(), "lazers-dashboard-location-"))
  try {
    const result = await runOwnedTestProcess(
      [process.execPath, join(import.meta.dir, "native-location.fixture.ts"), root],
      {
        timeoutMs: 30_000,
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
      stdout: expect.stringContaining(
        "PASS native inventory, shutdown event, and scoped RPC reload",
      ),
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

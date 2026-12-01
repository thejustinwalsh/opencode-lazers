import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  assertInstalledInventory,
  releaseInventory,
} from "../../scripts/release-qualification/inventory.ts"
import { stageInstalledUpgradeContracts } from "../../scripts/release-qualification/installed-upgrade.ts"

test("installed inventory refuses missing and truncated non-exported assets", async () => {
  const root = await mkdtemp(join(tmpdir(), "lazers-release-inventory-"))
  try {
    const staged = join(root, "staged")
    const installed = join(root, "installed")
    for (const path of [staged, installed]) await mkdir(join(path, "licenses"), { recursive: true })
    await writeFile(join(staged, "licenses/NOTICE"), "required notice")
    await writeFile(join(staged, "licenses/.npmignore"), "*.test.*")
    await writeFile(join(staged, "bun.lock"), "not shipped")
    for (const path of [staged, installed])
      await mkdir(join(path, "vendor/runntime"), { recursive: true })
    await writeFile(join(staged, "vendor/runntime/README.md"), "staging-only provenance")
    for (const path of [staged, installed])
      await writeFile(join(path, "vendor/runntime/pinned.tgz"), "archive")
    const manifest = '{"files":["licenses","vendor/runntime/*.tgz"]}'
    await writeFile(join(staged, "package.json"), manifest)
    await writeFile(join(installed, "package.json"), manifest)
    await writeFile(join(staged, "staging-only.txt"), "not declared")
    const inventory = await releaseInventory(staged)
    expect(inventory).toEqual(["licenses/NOTICE", "package.json", "vendor/runntime/pinned.tgz"])
    await expect(assertInstalledInventory(staged, installed, inventory)).rejects.toThrow(
      "Missing or truncated installed package file: licenses/NOTICE",
    )
    await writeFile(join(installed, "licenses/NOTICE"), "truncated")
    await expect(assertInstalledInventory(staged, installed, inventory)).rejects.toThrow(
      "Missing or truncated",
    )
    await writeFile(join(installed, "licenses/NOTICE"), "required notice")
    await assertInstalledInventory(staged, installed, inventory)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("upgrade qualification reuses owner tests but resolves only installed implementation", async () => {
  const root = await mkdtemp(join(tmpdir(), "lazers-release-contracts-"))
  try {
    await stageInstalledUpgradeContracts(fileURLToPath(new URL("../../", import.meta.url)), root)
    for (const name of [
      "upgrade",
      "pre-release-review",
      "integration-review",
      "installation-rollback",
      "populated-rollback",
      "runner-generation-23",
    ]) {
      const source = await readFile(join(root, `qualification/${name}.test.ts`), "utf8")
      expect(source).not.toContain('"../../src/')
      expect(source).toContain('"../node_modules/opencode-lazers/src/')
    }
    for (const name of ["legacy-v0.2.1.sqlite", "runner-generation-23.sqlite.gz"]) {
      expect(await Bun.file(join(root, "qualification/fixtures", name)).exists()).toBe(true)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

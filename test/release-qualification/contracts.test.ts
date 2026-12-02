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

test("the release packer accepts alternate artifact versions but rejects bad tags and output collisions", async () => {
  const root = await mkdtemp(join(tmpdir(), "lazers-release-collision-"))
  const checkout = fileURLToPath(new URL("../../", import.meta.url))
  const script = join(checkout, "scripts/release-package.ts")
  const manifestPath = join(checkout, "package.json")
  const manifest = await readFile(manifestPath, "utf8")
  const version = JSON.parse(manifest).version === "0.0.0" ? "0.0.1" : "0.0.0"
  const files = [`opencode-lazers-${version}.tgz`, "qualification.json"]
  const run = async (tag: string, output: string) => {
    const child = Bun.spawn([process.execPath, script, tag, output], {
      stdout: "ignore",
      stderr: "pipe",
    })
    const error = await new Response(child.stderr).text()
    expect(await child.exited).not.toBe(0)
    return error
  }
  try {
    const invalid = join(root, "invalid")
    expect(await run("v00.0.0", invalid)).toContain("Usage: bun run package:release")
    expect(await Bun.file(join(invalid, "qualification.json")).exists()).toBe(false)
    for (const [label, existing] of [
      ["success", files],
      ["archive-only", files.slice(0, 1)],
      ["receipt-only", files.slice(1)],
    ] as const) {
      const output = join(root, label)
      await mkdir(output)
      for (const file of existing) await writeFile(join(output, file), `prior ${file}\n`)
      expect(await run(`v${version}`, output)).toContain(
        "Release output already exists; use a fresh destination",
      )
      for (const file of files) {
        const artifact = Bun.file(join(output, file))
        if (existing.includes(file)) expect(await artifact.text()).toBe(`prior ${file}\n`)
        else expect(await artifact.exists()).toBe(false)
      }
    }
    expect(await readFile(manifestPath, "utf8")).toBe(manifest)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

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
    const checkout = fileURLToPath(new URL("../../", import.meta.url))
    await stageInstalledUpgradeContracts(checkout, root)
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
    const migrationTest = await readFile(
      join(checkout, "test/upgrade/runner-generation-23.test.ts"),
      "utf8",
    )
    expect(await readFile(join(root, "qualification/runner-generation-23.test.ts"), "utf8")).toBe(
      migrationTest
        .replaceAll('"../../src/', '"../node_modules/opencode-lazers/src/')
        .replaceAll('"../proposal.ts"', '"./proposal.ts"'),
    )
    expect(
      await readFile(join(root, "qualification/fixtures/runner-generation-23.sqlite.gz")),
    ).toEqual(
      await readFile(join(checkout, "test/upgrade/fixtures/runner-generation-23.sqlite.gz")),
    )
    expect(
      await Bun.file(
        join(checkout, "test/adoption-isolated-candidate/runner-generation-23.test.ts"),
      ).exists(),
    ).toBe(false)
    for (const name of ["legacy-v0.2.1.sqlite", "runner-generation-23.sqlite.gz"]) {
      expect(await Bun.file(join(root, "qualification/fixtures", name)).exists()).toBe(true)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

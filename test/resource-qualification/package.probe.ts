import assert from "node:assert/strict"
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { stageReleasePackage, smokeInstalledPackage } from "../../scripts/release-package.ts"
import { assertNoNativeBinaries } from "../../scripts/native-binary-check.ts"
import { assertReviewPackageFiles } from "../../scripts/code-review-package/review-package-files.ts"
import { runOwnedTestProcess } from "../../src/audit/wasm/owned-test-process.ts"

const root = fileURLToPath(new URL("../../", import.meta.url))
await mkdir(join(tmpdir(), "opencode"), { recursive: true })
const scratch = await mkdtemp(join(tmpdir(), "opencode/lz314-release-"))
async function run(cwd: string, command: string[]) {
  const result = await runOwnedTestProcess(command, { cwd, timeoutMs: 90_000 })
  assert.equal(result.exitCode, 0, `${command.join(" ")}\n${result.stderr}\n${result.stdout}`)
  return result.stdout
}
try {
  const buildRoot = join(scratch, "build")
  const dist = join(buildRoot, "dist")
  await mkdir(join(buildRoot, "scripts"), { recursive: true })
  await mkdir(dist)
  // Execute the existing build owner against isolated output, never live dist/.
  await symlink(join(root, "src"), join(buildRoot, "src"))
  await symlink(join(root, "node_modules"), join(buildRoot, "node_modules"))
  await cp(join(root, "scripts"), join(buildRoot, "scripts"), { recursive: true })
  await run(buildRoot, [process.execPath, "scripts/build-server.ts"])
  const pkg = join(scratch, "package")
  const consumer = join(scratch, "consumer")
  await mkdir(consumer)
  await stageReleasePackage({
    root,
    packageDirectory: pkg,
    distDirectory: dist,
    version: "0.2.1",
  })
  await assertNoNativeBinaries(pkg)
  await assertReviewPackageFiles(pkg)
  await run(pkg, [
    process.execPath,
    "pm",
    "pack",
    "--ignore-scripts",
    "--quiet",
    "--destination",
    scratch,
  ])
  await writeFile(join(consumer, "package.json"), '{"private":true}')
  await run(consumer, [
    process.execPath,
    "add",
    "--ignore-scripts",
    join(scratch, "opencode-lazers-0.2.1.tgz"),
  ])
  const installed = join(consumer, "node_modules/opencode-lazers")
  const sourceManifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"))
  const manifest = JSON.parse(await readFile(join(installed, "package.json"), "utf8"))
  assert.equal(manifest.packageManager, sourceManifest.packageManager)
  assert.equal(manifest.exports["./gui-experimental"], "./desktop/rune/plugin.toml")
  assert.equal(manifest.dependencies.runntime, undefined)
  for (const file of ["installed-smoke.ts", "installed-smoke-runner.ts"])
    await cp(join(root, "scripts/code-review-package", file), join(consumer, file))
  await smokeInstalledPackage(consumer, "0.2.1")
  console.log(
    JSON.stringify({
      installed: true,
      reviewSmoke: true,
      nativeBinaries: 0,
    }),
  )
} finally {
  await rm(scratch, { recursive: true, force: true })
}

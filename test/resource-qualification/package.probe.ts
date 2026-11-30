import assert from "node:assert/strict"
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL, fileURLToPath } from "node:url"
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
  await cp(join(root, "scripts/build-server.ts"), join(buildRoot, "scripts/build-server.ts"))
  await run(buildRoot, [process.execPath, "scripts/build-server.ts"])
  const config = join(buildRoot, "vite.config.mts")
  await writeFile(
    config,
    `
import base from ${JSON.stringify(join(root, "vite.config.ts"))}
import { gui } from ${JSON.stringify(import.meta.resolve("@opencode/plugin/gui/vite"))}
export default { ...base, root: ${JSON.stringify(root)}, plugins: [gui({outFile: ${JSON.stringify(join(dist, "gui-experimental.cjs"))}})] }
`,
  )
  await run(root, [process.execPath, "x", "--no-install", "vite", "build", "--config", config])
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
  assert.deepEqual(manifest.peerDependencies, sourceManifest.peerDependencies)
  assert.equal(manifest.dependencies.runntime, "0.2.0")
  assert.ok(manifest.bundledDependencies.includes("runntime"))
  assert.ok(
    (await readFile(join(root, sourceManifest.dependencies.runntime))).equals(
      await readFile(join(installed, sourceManifest.dependencies.runntime)),
    ),
    "committed archive survives release packing",
  )
  for (const file of ["installed-smoke.ts", "installed-smoke-runner.ts"])
    await cp(join(root, "scripts/code-review-package", file), join(consumer, file))
  await smokeInstalledPackage(consumer, "0.2.1")
  const zoo = pathToFileURL(join(installed, "node_modules/runntime/dist/zoo/index.mjs")).href
  const sourceZoo = import.meta.resolve("runntime/zoo")
  const pattern = /from "(\.\.\/classifier-[^"]+\.mjs)"/
  const shared = (await readFile(new URL(sourceZoo), "utf8")).match(pattern)![1]!
  assert.ok(
    (await readFile(new URL(shared, zoo))).equals(await readFile(new URL(shared, sourceZoo))),
    "consumer executes the corrected installed bundle, not registry code",
  )
  const staging = JSON.parse(
    await run(root, [
      process.execPath,
      join(root, "test/resource-qualification/staging.probe.ts"),
      zoo,
    ]),
  )
  assert.ok(
    staging.series.every(
      (row: { peakPending: number; steadyPending: number }) =>
        row.peakPending <= staging.tensorBytes && row.steadyPending === 0,
    ),
  )
  console.log(
    JSON.stringify({
      installed: true,
      reviewSmoke: true,
      nativeBinaries: 0,
      bundledStaging: staging,
    }),
  )
} finally {
  await rm(scratch, { recursive: true, force: true })
}

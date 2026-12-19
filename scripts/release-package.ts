import { existsSync } from "node:fs"
import { cp, mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { assertNoNativeBinaries } from "./native-binary-check.ts"
import { serverAssets, serverEntries } from "./build-server.ts"
import {
  assertReviewPackageFiles,
  reviewPackageFiles,
} from "./code-review-package/review-package-files.ts"
import {
  stageInstalledUpgradeContracts,
  qualifyInstalledUpgrade,
} from "./release-qualification/installed-upgrade.ts"
import { releaseInventory, assertInstalledInventory } from "./release-qualification/inventory.ts"

const runeDirectory = "desktop/rune"
const runeManifest = `./${runeDirectory}/plugin.toml`

const runtimeScripts = [
  ...serverEntries.map(([, file]) => `dist/${file}`),
  ...serverAssets.map((file) => `dist/${file}`),
]
const run = async (cwd: string, ...command: string[]) => {
  const process = Bun.spawn(command, { cwd, stdio: ["ignore", "inherit", "inherit"] })
  if ((await process.exited) !== 0) throw Error(`Failed: ${command.join(" ")}`)
}

/** Stages the normal release, including the exact locally pinned inference package.
 * A relative tarball locator cannot resolve from a downstream consumer's cwd;
 * install it here first, then bundle it under its actual version for publication. */
export async function stageReleasePackage(options: {
  root: string
  packageDirectory: string
  version: string
  distDirectory?: string
  changelog?: string
  rune?: boolean
}) {
  const { root, packageDirectory: pkg, version } = options
  const dist = options.distDirectory ?? join(root, "dist")
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"))
  manifest.version = version
  if (options.rune) {
    // The Solid reference stays on its shipped host SDK during the port. Native archives
    // resolve server peers to the same release as the pinned Rune contract.
    const hostVersion = manifest.devDependencies["@opencode/rune-sdk"]?.match(
      /^npm:@opencode\/plugin@(.+)$/,
    )?.[1]
    if (!hostVersion) throw Error("Missing pinned Rune SDK release")
    for (const peer of ["@opencode/plugin", "@opencode/schema", "@opencode/client"])
      manifest.peerDependencies[peer] = hostVersion
    manifest.exports["./gui-experimental"] = runeManifest
    delete manifest.exports["./webgpu/rpc"]
    delete manifest.exports["./webgpu/contract"]
    delete manifest.exports["./webgpu/system-one"]
    for (const dependency of ["runntime", "typegpu", "elkjs", "@tanstack/solid-virtual"])
      delete manifest.dependencies[dependency]
    manifest.bundledDependencies = manifest.bundledDependencies.filter(
      (name: string) => name !== "runntime",
    )
    manifest.files = manifest.files.filter((file: string) => file !== "vendor/runntime/*.tgz")
    manifest.files.push(runeDirectory)
    const rune = join(pkg, runeDirectory)
    await cp(join(root, runeDirectory), rune, { recursive: true })
    const file = join(rune, "plugin.toml")
    const toml = await readFile(file, "utf8")
    const versionLine = /^version = "[^"]+"$/m
    if (!versionLine.test(toml)) throw Error("Rune manifest is missing its version")
    await writeFile(file, toml.replace(versionLine, `version = "${version}"`))
  }
  delete manifest.devDependencies
  delete manifest.scripts
  await mkdir(join(pkg, "dist"), { recursive: true })
  await Promise.all([
    writeFile(join(pkg, "package.json"), JSON.stringify(manifest, null, 2) + "\n"),
    cp(join(root, "README.md"), join(pkg, "README.md")),
    cp(options.changelog ?? join(root, "CHANGELOG.md"), join(pkg, "CHANGELOG.md")),
    cp(join(root, "licenses"), join(pkg, "licenses"), { recursive: true }),
    ...(!options.rune
      ? [cp(join(root, "vendor/runntime"), join(pkg, "vendor/runntime"), { recursive: true })]
      : []),
    cp(join(root, "src"), join(pkg, "src"), {
      recursive: true,
      filter: (file) => !/\.(?:test|fixture)\.[cm]?[jt]sx?$/.test(basename(file)),
    }),
    ...runtimeScripts.map((file) => cp(join(dist, file.slice(5)), join(pkg, file))),
    ...(!options.rune
      ? [cp(join(dist, "gui-experimental.cjs"), join(pkg, "dist/gui-experimental.cjs"))]
      : []),
  ])
  // This resolves the committed archive, never a registry version of ruNNtime.
  // Packing consumes this installed tree without re-resolving the release locator.
  await run(pkg, "bun", "install", "--ignore-scripts", "--production")
  if (!options.rune) {
    const inference = JSON.parse(
      await readFile(join(pkg, "node_modules/runntime/package.json"), "utf8"),
    )
    manifest.dependencies.runntime = inference.version
    manifest.bundledDependencies = [
      ...new Set([...(manifest.bundledDependencies ?? []), "runntime"]),
    ]
    await writeFile(join(pkg, "package.json"), JSON.stringify(manifest, null, 2) + "\n")
  }
}

/** Checks an installed release's normal exports, workers and Review behavior. */
export async function smokeInstalledPackage(consumer: string, version: string) {
  await assertNoNativeBinaries(join(consumer, "node_modules"))
  await run(
    consumer,
    "bun",
    "-e",
    `const manifest = await Bun.file("node_modules/opencode-lazers/package.json").json()
      if (manifest.version !== ${JSON.stringify(version)}) throw Error("Installed version mismatch")
      const exports = Object.values(manifest.exports).flatMap((entry) =>
        typeof entry === "string" ? [entry] : Object.values(entry))
      for (const entry of [...exports, ...${JSON.stringify(runtimeScripts)}]) {
        if (!(await Bun.file("node_modules/opencode-lazers/" + entry).exists()))
          throw Error("Missing installed plugin entry: " + entry)
      }
      if (manifest.exports["./gui-experimental"] === ${JSON.stringify(runeManifest)}) {
        for (const peer of ["@opencode/plugin", "@opencode/schema", "@opencode/client"]) {
          const resolved = await Bun.file("node_modules/" + peer + "/package.json").json()
          if (resolved.version !== manifest.peerDependencies[peer]) throw Error("Rune peer version mismatch: " + peer)
        }
        if (manifest.dependencies.runntime || manifest.dependencies.typegpu) throw Error("Retired local inference dependencies remain in the native archive")
        const desktop = Bun.TOML.parse(await Bun.file("node_modules/opencode-lazers/" + ${JSON.stringify(runeManifest)}).text())
        if (desktop.version !== manifest.version) throw Error("Rune manifest version mismatch")
        if (desktop.entry !== "init.js" || !(await Bun.file("node_modules/opencode-lazers/desktop/rune/init.js").exists()))
          throw Error("Missing installed Rune window entry")
      }
      const { default: plugin } = await import("opencode-lazers")
      if (!plugin) throw Error("Missing server plugin")
      console.log("Installed opencode-lazers-${version}.tgz: exports and runtime files are present")`,
  )
  await run(consumer, "bun", "run", "installed-smoke-runner.ts")
  await cp(
    new URL("./release-qualification/installed-fallow.ts", import.meta.url),
    join(consumer, "installed-fallow.ts"),
  )
  await run(consumer, "bun", "run", "installed-fallow.ts")
  await assertReviewPackageFiles(join(consumer, "node_modules/opencode-lazers"), reviewPackageFiles)
  await stageInstalledUpgradeContracts(fileURLToPath(new URL("..", import.meta.url)), consumer)
  const upgrade = await qualifyInstalledUpgrade(consumer)
  if (upgrade.exitCode !== 0) throw Error("Installed upgrade contracts failed")
  return upgrade
}

async function main() {
  const root = fileURLToPath(new URL("..", import.meta.url))
  const args = process.argv.slice(2)
  const rune = args.at(-1) === "--rune"
  if (rune) args.pop()
  const [tag, destination, changelog] = args
  if (
    !tag ||
    !/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(tag) ||
    !destination ||
    args.length > 3 ||
    changelog?.startsWith("--")
  )
    throw Error(
      "Usage: bun run package:release vMAJOR.MINOR.PATCH OUTPUT_DIRECTORY [CHANGELOG_FILE] [--rune]",
    )
  const output = resolve(destination)
  // Publishing checks the checkout manifest in CI; artifact-only builds stamp the requested version.
  const version = tag.slice(1)
  await mkdir(output, { recursive: true })
  const filename = `opencode-lazers-${version}.tgz`
  const archive = join(output, filename)
  const receiptPath = join(output, "qualification.json")
  if (existsSync(archive) || existsSync(receiptPath))
    throw Error(`Release output already exists; use a fresh destination: ${output}`)
  // Reserve the receipt before building so two runs cannot share one destination.
  const receiptFile = await open(receiptPath, "wx")
  let staging: string | undefined
  const receipt: Record<string, unknown> = {
    version,
    status: "running",
    bun: Bun.version,
    platform: process.platform,
    architecture: process.arch,
    startedAt: new Date().toISOString(),
  }
  try {
    staging = await mkdtemp(join(tmpdir(), "lazers-release-"))
    await run(root, "bun", "run", rune ? "build:server" : "build")
    const { installedSmokePath } = await import("./code-review-package/installed-smoke.ts")
    const pkg = join(staging, "package")
    const consumer = join(staging, "consumer")
    await mkdir(consumer)
    await stageReleasePackage({
      root,
      packageDirectory: pkg,
      version,
      rune,
      changelog: changelog ? resolve(changelog) : undefined,
    })
    await Promise.all([
      writeFile(
        join(consumer, "package.json"),
        JSON.stringify({ name: "lazers-install-smoke", private: true }),
      ),
      cp(installedSmokePath, join(consumer, "installed-smoke.ts")),
      cp(
        join(root, "scripts/code-review-package/installed-smoke-runner.ts"),
        join(consumer, "installed-smoke-runner.ts"),
      ),
    ])
    await assertNoNativeBinaries(pkg)
    await assertReviewPackageFiles(pkg, reviewPackageFiles)
    const inventory = await releaseInventory(pkg)
    receipt.inventory = inventory
    await run(pkg, "bun", "pm", "pack", "--destination", staging)
    await run(consumer, "bun", "add", "--ignore-scripts", join(staging, filename))
    await assertInstalledInventory(pkg, join(consumer, "node_modules/opencode-lazers"), inventory)
    receipt.upgrade = await smokeInstalledPackage(consumer, version)
    receipt.installedVersion = version
    receipt.producers = "passed"
    await cp(join(staging, filename), archive, { force: false, errorOnExist: true })
    receipt.status = "passed"
  } catch (error) {
    receipt.status = "failed"
    receipt.error = error instanceof Error ? error.message : String(error)
    throw error
  } finally {
    receipt.finishedAt = new Date().toISOString()
    try {
      if (staging) {
        const upgradeReceipt = Bun.file(join(staging, "consumer/upgrade-qualification.json"))
        if (await upgradeReceipt.exists()) receipt.upgrade = await upgradeReceipt.json()
      }
      await receiptFile.writeFile(JSON.stringify(receipt, null, 2) + "\n")
    } finally {
      try {
        await receiptFile.close()
      } finally {
        if (staging) await rm(staging, { recursive: true, force: true })
      }
    }
  }
}

if (import.meta.main) await main()

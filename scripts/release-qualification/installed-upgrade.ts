import { cp, mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

const contracts = [
  "upgrade.test.ts",
  "pre-release-review.test.ts",
  "integration-review.test.ts",
  "installation-rollback.test.ts",
  "populated-rollback.test.ts",
  "runner-generation-23.test.ts",
] as const

/** Reuse the schema owners' contracts, resolving implementation only from the clean install. */
export async function stageInstalledUpgradeContracts(root: string, consumer: string) {
  const destination = join(consumer, "qualification")
  await mkdir(destination, { recursive: true })
  await cp(join(root, "test/upgrade/fixtures"), join(destination, "fixtures"), {
    recursive: true,
  })
  for (const file of contracts) {
    const source = await readFile(join(root, "test/upgrade", file), "utf8")
    await writeFile(
      join(destination, file),
      source
        .replaceAll('"../../src/', '"../node_modules/opencode-lazers/src/')
        .replaceAll('"../proposal.ts"', '"./proposal.ts"'),
    )
  }
  const proposal = await readFile(join(root, "test/proposal.ts"), "utf8")
  await writeFile(
    join(destination, "proposal.ts"),
    proposal.replaceAll('"../src/', '"../node_modules/opencode-lazers/src/'),
  )
}

export async function qualifyInstalledUpgrade(consumer: string) {
  const command = ["bun", "test", "--timeout", "120000", "./qualification/"]
  const child = Bun.spawn(command, {
    cwd: consumer,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  process.stdout.write(stdout)
  process.stderr.write(stderr)
  const receipt = { command: command.join(" "), exitCode, stdout, stderr }
  await writeFile(join(consumer, "upgrade-qualification.json"), JSON.stringify(receipt, null, 2))
  return receipt
}

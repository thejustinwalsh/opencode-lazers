import { mkdtemp, rm } from "node:fs/promises"
import { basename, join } from "node:path"
import { tmpdir } from "node:os"

/** Check the same formatted bytes produced by regeneration without updating the checkout. */
export async function writeRuneGeneratedFile(destination: string, source: string) {
  const scratch = await mkdtemp(join(tmpdir(), "lazers-rune-generated-"))
  try {
    const staged = join(scratch, basename(destination))
    await Bun.write(staged, source)
    const formatter = Bun.spawn([process.execPath, "fmt", staged], {
      stdout: "inherit",
      stderr: "inherit",
    })
    if ((await formatter.exited) !== 0) throw new Error(`Could not format ${basename(destination)}`)
    const generated = await Bun.file(staged).text()
    if (process.argv.includes("--check")) {
      if (generated !== (await Bun.file(destination).text()))
        throw new Error(`${destination} is out of date. Regenerate the native adapter.`)
    } else await Bun.write(destination, generated)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

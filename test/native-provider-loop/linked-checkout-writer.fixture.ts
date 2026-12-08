import { expect } from "bun:test"
import { $ } from "bun"
import { chmod, mkdir, readFile, unlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { waitFor } from "./native-scheduler-support.ts"

export async function linkedCheckoutWriter(
  root: string,
  createTask: () => Promise<string>,
  removeTask: (directory: string) => Promise<void>,
) {
  const nested = join(dirname(root), "nested.gitconfig")
  const linked = join(dirname(root), "linked.gitconfig")
  const hooks = join(dirname(root), "linked-hooks")
  const hook = join(hooks, "post-index-change")
  const rule = `includeIf.gitdir:${root}/.git/worktrees/.path`
  await mkdir(hooks)
  await $`git config --file ${linked} core.hooksPath ${hooks}`.quiet()
  await $`git config --file ${nested} ${rule} ${linked}`.quiet()
  await $`git -C ${root} config --add include.path ${nested}`.quiet()
  await writeFile(
    hook,
    [
      "#!/bin/sh",
      "set -eu",
      'exec 3>>"$PWD/README.md"',
      'rm -- "$0"',
      'printf ready > "$PWD/checkout-writer-ready"',
      "(",
      "  tries=1500",
      '  while [ ! -e "$PWD/release-checkout-writer" ]; do',
      '    [ "$tries" -gt 0 ] || exit 1',
      "    tries=$((tries - 1))",
      "    sleep 0.02",
      "  done",
      "  printf 'linked writer append\\n' >&3",
      '  printf done > "$PWD/checkout-writer-done"',
      ") </dev/null >/dev/null 2>&1 &",
      "",
    ].join("\n"),
  )
  await chmod(hook, 0o755)
  try {
    const sourceConfig = await $`git -C ${root} config --includes --list`.text()
    expect(sourceConfig).toContain("includeif.gitdir:")
    expect(sourceConfig).not.toContain(`core.hookspath=${hooks}`)
    const directory = await createTask()
    await waitFor(
      async () => (await Bun.file(join(directory, "checkout-writer-ready")).exists()) || undefined,
      "linked index hook",
    )
    expect(await Bun.file(hook).exists()).toBe(false)
    const cacheSeeded = await Bun.file(join(directory, "build/deps/value")).exists()
    await writeFile(join(directory, "release-checkout-writer"), "go")
    await waitFor(
      async () => (await Bun.file(join(directory, "checkout-writer-done")).exists()) || undefined,
      "linked checkout writer append",
    )
    const source = await readFile(join(root, "README.md"), "utf8")
    const tracked = await readFile(join(directory, "README.md"), "utf8")
    await removeTask(directory)
    expect({ tracked, cacheSeeded }).toEqual({
      tracked: source + "linked writer append\n",
      cacheSeeded: false,
    })
  } finally {
    await $`git config --file ${nested} --unset ${rule}`.quiet()
    await unlink(hook).catch(() => undefined)
  }
}

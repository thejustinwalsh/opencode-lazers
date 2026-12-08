import { expect, test } from "bun:test"
import { $ } from "bun"
import { constants } from "node:fs"
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { probeNativeWorktreeStorage } from "../../test/native-provider-loop/native-worktree-capabilities.ts"
import {
  nativeNoStartRevisionUnchanged,
  prepareNativeNoStartRevision,
} from "./native-worktree-cache.ts"
import { nativeCopyOnWriteGitStrategy } from "./native-worktree-strategy.ts"
import { publishCacheDirectoryNoReplace, seedNativeWorktreeCaches } from "./worktree-caches.ts"

async function cacheFixture(name: string) {
  const temporary = await realpath(await mkdtemp(join(tmpdir(), `lazers-native-cache-${name}-`)))
  const root = join(temporary, "project")
  const worktreeRoot = `${root}.worktrees`
  const directory = join(worktreeRoot, "task")
  await mkdir(root)
  await writeFile(join(root, ".gitignore"), "build/\n")
  await writeFile(join(root, "README.md"), "tracked fixture\n")
  await $`git -C ${root} init --quiet --initial-branch=main`.quiet()
  await $`git -C ${root} add .gitignore README.md`.quiet()
  await $`git -C ${root} commit -qm "fixture: cache seed"`.quiet()
  await mkdir(join(root, "build/deps"), { recursive: true })
  await writeFile(join(root, "build/deps", "value"), "source cache")
  await writeFile(join(root, "build/deps", "second"), "second source file")
  await mkdir(worktreeRoot)
  await $`git -C ${root} worktree add --detach -- ${directory} HEAD`.quiet()
  return { temporary, root, directory }
}

test("the native Git strategy preserves its ref and forces tracked-file clones when supported", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lazers-native-worktree-cow-")))
  try {
    await writeFile(join(root, "same.txt"), "same tracked bytes\n")
    await writeFile(join(root, "revision.txt"), "first\n")
    await $`git -C ${root} init --quiet --initial-branch=main`.quiet()
    await $`git -C ${root} add same.txt revision.txt`.quiet()
    await $`git -C ${root} commit -qm "fixture: first revision"`.quiet()
    const requestedRef = (await $`git -C ${root} rev-parse HEAD`.text()).trim()
    await writeFile(join(root, "revision.txt"), "second\n")
    await $`git -C ${root} add revision.txt`.quiet()
    await $`git -C ${root} commit -qm "fixture: second revision"`.quiet()

    const probe = join(root, "clone-probe")
    const cloneSupported = await copyFile(
      join(root, "same.txt"),
      probe,
      constants.COPYFILE_FICLONE_FORCE,
    ).then(
      async () => {
        await rm(probe)
        return true
      },
      () => false,
    )
    const cloneFlags: number[] = []
    const strategy = nativeCopyOnWriteGitStrategy({
      projectDirectory: root,
      copyOnWriteOption: true,
      cloneFile: (source, target, flags) => {
        cloneFlags.push(flags ?? 0)
        return copyFile(source, target, flags)
      },
    })
    const destination = join(root, ".worktrees", "collision-adjusted")
    await mkdir(join(root, ".worktrees"), { recursive: true })
    const created = await Effect.runPromise(
      strategy.create({
        sourceDirectory: root,
        directory: destination,
        branch: requestedRef,
      }),
    )

    expect(created.directory).toBe(destination)
    expect((await $`git -C ${destination} rev-parse HEAD`.text()).trim()).toBe(requestedRef)
    expect(await readFile(join(destination, "same.txt"), "utf8")).toBe("same tracked bytes\n")
    if (cloneSupported) {
      expect(cloneFlags.length).toBeGreaterThan(1)
      expect(cloneFlags.every((flags) => flags & constants.COPYFILE_FICLONE_FORCE)).toBe(true)
    }

    expect(await Effect.runPromise(strategy.list(root))).toEqual([
      { directory: root, type: "root" },
      { directory: destination, type: "worktree" },
    ])
    await writeFile(join(destination, "same.txt"), "worker edit\n")
    expect(await readFile(join(root, "same.txt"), "utf8")).toBe("same tracked bytes\n")
    const dirtyRemoval = await Effect.runPromiseExit(
      strategy.remove({ directory: destination, force: false }),
    )
    expect(dirtyRemoval).toMatchObject({
      _tag: "Failure",
      cause: { reasons: [{ error: { _tag: "Worktree.OperationError", forceRequired: true } }] },
    })
    await writeFile(join(destination, "same.txt"), "same tracked bytes\n")
    await Effect.runPromise(strategy.remove({ directory: destination, force: false }))
    expect(
      (await Effect.runPromise(strategy.list(root))).map((entry) => entry.directory),
    ).not.toContain(destination)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("an external checkout filter in the requested ref keeps the ordinary checkout", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lazers-native-worktree-filter-")))
  try {
    await $`git -C ${root} init --quiet --initial-branch=main`.quiet()
    await writeFile(join(root, ".gitattributes"), "tracked.txt filter=fixture\n")
    await writeFile(join(root, "tracked.txt"), "unchanged bytes\n")
    await $`git -C ${root} add .gitattributes tracked.txt`.quiet()
    await $`git -C ${root} commit -qm "fixture: filtered revision"`.quiet()
    const requestedRef = (await $`git -C ${root} rev-parse HEAD`.text()).trim()
    await $`git -C ${root} rm -q .gitattributes`.quiet()
    await $`git -C ${root} commit -qm "fixture: remove filter attribute from source"`.quiet()
    await $`git -C ${root} config filter.fixture.smudge ${"printf ran > filter-ran; cat"}`.quiet()
    let cloneAttempts = 0
    const strategy = nativeCopyOnWriteGitStrategy({
      projectDirectory: root,
      copyOnWriteOption: true,
      cloneFile: async () => {
        cloneAttempts++
        throw new Error("unexpected clone attempt")
      },
    })
    const directory = join(root, "linked")
    await Effect.runPromise(
      strategy.create({ sourceDirectory: root, directory, branch: requestedRef }),
    )
    expect(await readFile(join(directory, "filter-ran"), "utf8")).toBe("ran")
    expect(await readFile(join(directory, "tracked.txt"), "utf8")).toBe("unchanged bytes\n")
    expect(cloneAttempts).toBe(0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("unsupported clones and unproven worktree config keep ordinary native Git", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lazers-native-worktree-fallback-")))
  try {
    await writeFile(join(root, "tracked.txt"), "ordinary checkout\n")
    await $`git -C ${root} init --quiet --initial-branch=main`.quiet()
    await $`git -C ${root} add tracked.txt`.quiet()
    await $`git -C ${root} commit -qm "fixture: tracked file"`.quiet()
    const requestedRef = (await $`git -C ${root} rev-parse HEAD`.text()).trim()
    let cloneAttempts = 0
    const strategy = nativeCopyOnWriteGitStrategy({
      projectDirectory: root,
      copyOnWriteOption: { caches: ["build/deps"] },
      cloneFile: async () => {
        cloneAttempts++
        throw new Error("forced clone unsupported")
      },
    })
    const destination = join(root, ".worktrees", "fallback")
    await mkdir(join(root, ".worktrees"), { recursive: true })

    await expect(
      Effect.runPromise(
        strategy.create({
          sourceDirectory: root,
          directory: destination,
          branch: requestedRef,
        }),
      ),
    ).resolves.toEqual({ directory: destination })
    expect(cloneAttempts).toBe(1)
    expect(await readFile(join(destination, "tracked.txt"), "utf8")).toBe("ordinary checkout\n")
    await Effect.runPromise(strategy.remove({ directory: destination, force: false }))

    // A new linked checkout may load a different config.worktree than the source.
    await $`git -C ${root} config extensions.worktreeConfig true`.quiet()
    await Effect.runPromise(strategy.create({ sourceDirectory: root, directory: destination }))
    expect(cloneAttempts).toBe(1)
    await Effect.runPromise(strategy.remove({ directory: destination, force: false }))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("native cache publication is atomic and never replaces an empty or populated destination", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lazers-cache-publish-")))
  try {
    const source = join(root, "source")
    await writeFile(source, "probe source")
    const capabilities = await probeNativeWorktreeStorage(source, root)
    const staged = join(root, "staged")
    const empty = join(root, "empty")
    const populated = join(root, "populated")
    await mkdir(staged)
    await writeFile(join(staged, "complete"), "complete staged tree")
    await mkdir(empty)
    await mkdir(populated)
    await writeFile(join(populated, "owner"), "concurrent writer")

    if (!capabilities.atomicNoReplace) {
      expect(() => publishCacheDirectoryNoReplace(staged, empty)).toThrow()
      expect(await readdir(empty)).toEqual([])
      expect(await readFile(join(staged, "complete"), "utf8")).toBe("complete staged tree")
      return
    }

    expect(() => publishCacheDirectoryNoReplace(staged, empty)).toThrow(
      "Atomic no-replace cache publication failed",
    )
    expect(await readdir(empty)).toEqual([])
    expect(await readFile(join(staged, "complete"), "utf8")).toBe("complete staged tree")

    expect(() => publishCacheDirectoryNoReplace(staged, populated)).toThrow(
      "Atomic no-replace cache publication failed",
    )
    expect(await readFile(join(populated, "owner"), "utf8")).toBe("concurrent writer")
    expect(await readdir(populated)).toEqual(["owner"])

    const published = join(root, "published")
    publishCacheDirectoryNoReplace(staged, published)
    expect(await readFile(join(published, "complete"), "utf8")).toBe("complete staged tree")
    expect(await Bun.file(staged).exists()).toBe(false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("no-start cache eligibility rejects project updates hidden by an equal millisecond stamp", async () => {
  const observations = [
    { projectID: "project", canonical: "/project", updated: 1000, startCommand: null },
    {
      projectID: "project",
      canonical: "/project",
      updated: 1000,
      startCommand: "bun install --frozen-lockfile",
    },
  ]
  const before = await prepareNativeNoStartRevision(
    async () => observations.shift(),
    () => 1001,
  )
  expect(before).toBeUndefined()

  const initial = {
    projectID: "project",
    canonical: "/project",
    updated: 1000,
    startCommand: null,
  }
  expect(
    await nativeNoStartRevisionUnchanged(
      initial,
      async () => ({ ...initial, updated: 1001 }),
      () => 1002,
    ),
  ).toBe(false)
})

test("native no-start task cache seeds stage completely and keep concurrent destinations", async () => {
  const config = { caches: ["build/deps"] }
  const fixture = await cacheFixture("atomic")
  try {
    const capabilities = await probeNativeWorktreeStorage(
      join(fixture.root, "README.md"),
      fixture.temporary,
    )
    const copyForBehaviorTest: typeof copyFile = (source, target, mode) =>
      copyFile(
        source,
        target,
        mode === undefined ? undefined : mode & ~constants.COPYFILE_FICLONE_FORCE,
      )
    if (capabilities.forcedClone && capabilities.atomicNoReplace) {
      const flags: number[] = []
      await seedNativeWorktreeCaches(fixture.root, fixture.directory, config, {
        cloneFile: (source, target, mode) => {
          flags.push(mode ?? 0)
          return copyFile(source, target, mode)
        },
      })
      expect(await readFile(join(fixture.directory, "build/deps/value"), "utf8")).toBe(
        "source cache",
      )
      expect(await readFile(join(fixture.directory, "build/deps/second"), "utf8")).toBe(
        "second source file",
      )
      expect(flags.length).toBeGreaterThan(1)
      expect(flags.every((mode) => mode & constants.COPYFILE_FICLONE_FORCE)).toBe(true)
    } else {
      await seedNativeWorktreeCaches(fixture.root, fixture.directory, config)
      expect(await readdir(fixture.directory)).not.toContain("build")
    }

    const failed = join(fixture.root + ".worktrees", "staging-failure")
    await $`git -C ${fixture.root} worktree add --detach -- ${failed} HEAD`.quiet()
    let stagedCopies = 0
    await seedNativeWorktreeCaches(fixture.root, failed, config, {
      cloneFile: (source, target, mode) => {
        if (typeof target === "string" && target.includes("/content/") && ++stagedCopies === 2)
          throw new Error("injected mid-staging failure")
        return copyForBehaviorTest(source, target, mode)
      },
    })
    expect(stagedCopies).toBe(2)
    expect(await readdir(failed)).not.toContain("build")

    let refusedPublication = false
    await seedNativeWorktreeCaches(fixture.root, failed, config, {
      cloneFile: copyForBehaviorTest,
      publish: () => {
        refusedPublication = true
        throw new Error("injected no-replace capability failure")
      },
    })
    expect(refusedPublication).toBe(true)
    expect(await readdir(failed)).not.toContain("build")

    for (const [name, populated] of [
      ["concurrent-empty", false],
      ["concurrent-populated", true],
    ] as const) {
      const directory = join(fixture.root + ".worktrees", name)
      await $`git -C ${fixture.root} worktree add --detach -- ${directory} HEAD`.quiet()
      await mkdir(join(directory, "build"))
      const target = join(directory, "build/deps")
      let publisherEntered = false
      await seedNativeWorktreeCaches(fixture.root, directory, config, {
        publish: async (staged, destination) => {
          publisherEntered = true
          expect(await readFile(join(staged, "value"), "utf8")).toBe("source cache")
          await mkdir(destination)
          if (populated) await writeFile(join(destination, "owner"), "concurrent writer")
          publishCacheDirectoryNoReplace(staged, destination)
        },
        cloneFile: copyForBehaviorTest,
      })
      expect(publisherEntered).toBe(true)
      if (populated) expect(await readFile(join(target, "owner"), "utf8")).toBe("concurrent writer")
      else expect(await readdir(target)).toEqual([])
    }
  } finally {
    await rm(fixture.temporary, { recursive: true, force: true })
  }
})

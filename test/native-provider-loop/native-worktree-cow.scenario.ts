import { expect, test } from "bun:test"
import { $ } from "bun"
import { chmod, copyFile, mkdir, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import type { OpenCodeClient } from "@opencode/client/promise"
import { projectKeyFor } from "../../src/project-key.ts"
import { nativeHost } from "../../src/runner/native.ts"
import { TaskRepository } from "../../src/storage.ts"
import { probeNativeWorktreeStorage } from "./native-worktree-capabilities.ts"
import { withNativeServer } from "./native-server.fixture.ts"
import { waitFor } from "./native-scheduler-support.ts"
import { linkedCheckoutWriter } from "./linked-checkout-writer.fixture.ts"

const started = "started\n"
const initialTracked = "project edit\n"
const startTracked = "start edit\n"
const lateTracked = "late writer edit\n"
const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

// OpenCode 2.5.0 began removing a worktree and its registry row when the project
// start command fails; 2.4.x retains both so the failed start can be inspected.
const autoRemovesFailedStartWorktree = (version: string) => {
  const [major = 0, minor = 0] = version.split(".").map(Number)
  return major > 2 || (major === 2 && minor >= 5)
}

const directoryExists = async (directory: string) => {
  try {
    await readdir(directory)
    return true
  } catch {
    return false
  }
}

function settingsFromAnotherProject(client: OpenCodeClient, caller: string, key: string) {
  return async (enabled: boolean) => {
    const response = await waitFor(
      () =>
        client.rpc
          .call({
            rpcID: "lz.projects",
            method: "setSetting",
            location: { directory: caller },
            input: {
              scope: { kind: "project", key },
              name: "worktreeCopyOnWrite",
              value: enabled,
            },
          })
          .catch((error: unknown) => {
            if (error instanceof Error && error.message.includes("RPC is unavailable"))
              return undefined
            throw error
          }),
      "Projects RPC in the other checkout",
    )
    expect(response.output).toEqual({ ok: true })
  }
}

test("native copy-on-write checkout preserves native start and Git ownership", async () => {
  const config = {
    worktreeCopyOnWrite: { caches: ["build/deps"] },
    leadingPlugin: "custom-worktree",
    async setup(root: string, configDirectory: string) {
      const caller = join(dirname(root), "caller")
      await $`git init --quiet --initial-branch=main ${caller}`.quiet()
      await $`git -C ${caller} commit --allow-empty -qm "fixture: settings caller"`.quiet()
      await mkdir(join(configDirectory, "custom-worktree"))
      await writeFile(
        join(configDirectory, "custom-worktree", "index.js"),
        `import { mkdir, rm } from "node:fs/promises"
export default { id: "fixture.custom-worktree", async setup(ctx) {
  await ctx.worktree.transform((editor) => editor.add({
    id: "fixture-custom",
    async create({ directory }) {
      await mkdir(directory);
      return { directory };
    },
    async remove({ directory }) { await rm(directory, { recursive: true }); },
    async list() { return []; },
  }));
}};
`,
      )
      await writeFile(join(root, ".gitignore"), "build/\n")
      await $`git -C ${root} add .gitignore`.quiet()
      await $`git -C ${root} commit -qm "test: ignore the dependency cache"`.quiet()
      await mkdir(join(root, "build/deps"), { recursive: true })
      await writeFile(join(root, "build/deps", "value"), "source cache")
      await writeFile(join(root, "README.md"), initialTracked)
      await $`git -C ${root} add README.md`.quiet()
      await $`git -C ${root} commit -qm "test: mark the tracked fixture"`.quiet()
    },
  }

  await withNativeServer(
    async (client, fixture, lifecycle) => {
      const root = fixture.root
      const source = join(root, "README.md")
      const sourceContents = await readFile(source, "utf8")
      await client.skill.list({ location: { directory: root } })
      const project = (await client.project.list()).find((entry) => entry.canonical === root)!
      const projectKey = (await projectKeyFor(root)).key
      const worktreeRoot = root + ".worktrees"
      const requestedRef = (await $`git -C ${root} rev-parse HEAD`.text()).trim()
      // An unrelated, anchored Git policy must not disable either positive CoW path.
      const unrelated = "includeIf.gitdir:~/unrelated-project/.path"
      await $`git -C ${root} config ${unrelated} ${join(fixture.state, "not-included.gitconfig")}`.quiet()
      await mkdir(worktreeRoot, { recursive: true })
      const storageCapabilities = await probeNativeWorktreeStorage(source, fixture.state)
      const supportsClone = storageCapabilities.forcedClone
      const supportsCacheSeed =
        storageCapabilities.forcedClone && storageCapabilities.atomicNoReplace
      let prepareCapturedStartRace: (() => Promise<void>) | undefined
      const writerScript = join(fixture.state, "gated-writer.sh")
      await writeFile(
        writerScript,
        [
          "set -eu",
          'directory="$1"',
          "tries=1500",
          'while [ ! -e "$directory/release-writer" ]; do',
          '  [ "$tries" -gt 0 ] || exit 1',
          "  tries=$((tries - 1))",
          "  sleep 0.02",
          "done",
          `printf '%s\\n' ${shellQuote(lateTracked.trimEnd())} > "$directory/README.md"`,
          'printf done > "$directory/writer-done"',
          "",
        ].join("\n"),
      )
      const startCommand = [
        "set -eu",
        `test "$OPENCODE_WORKTREE_BASE" = ${shellQuote(root)}`,
        'test "$OPENCODE_WORKTREE_PATH" = "$PWD"',
        'cmp "$OPENCODE_WORKTREE_BASE/README.md" "$OPENCODE_WORKTREE_PATH/README.md"',
        'test ! -e "$OPENCODE_WORKTREE_PATH/build/deps/value"',
        // Git records the original checkout inode; CoW installs a different inode before start.
        "git ls-files --debug -- README.md | awk '/ino:/ { print $4 }' > index-inode",
        "ls -i README.md | awk '{ printf \"%.0f\\n\", $1 % 4294967296 }' > start-inode",
        `printf '%s\\n' ${shellQuote(started.trimEnd())} >> "$OPENCODE_WORKTREE_PATH/start-count"`,
        `printf '%s\\n' ${shellQuote(startTracked.trimEnd())} > "$OPENCODE_WORKTREE_PATH/README.md"`,
        `printf '%s\\n' 'created by start' > "$OPENCODE_WORKTREE_PATH/start-created.txt"`,
        'mkdir -p "$OPENCODE_WORKTREE_PATH/build/deps"',
        `printf '%s\\n' 'created by start' > "$OPENCODE_WORKTREE_PATH/build/deps/value"`,
        `/bin/sh ${shellQuote(writerScript)} "$OPENCODE_WORKTREE_PATH" </dev/null >/dev/null 2>&1 &`,
      ].join("\n")
      await client.project.update({
        projectID: project.id,
        commands: { start: startCommand },
      })

      const verifyStartedTree = async (directory: string, shared = supportsClone) => {
        expect(await readFile(join(directory, "start-count"), "utf8")).toBe(started)
        expect(await readFile(join(directory, "README.md"), "utf8")).toBe(startTracked)
        expect(await readFile(join(directory, "start-created.txt"), "utf8")).toBe(
          "created by start\n",
        )
        expect(await readFile(join(directory, "build/deps/value"), "utf8")).toBe(
          "created by start\n",
        )
        expect(await readFile(source, "utf8")).toBe(sourceContents)
        expect(await Bun.file(join(directory, "writer-done")).exists()).toBe(false)
        const indexInode = await readFile(join(directory, "index-inode"), "utf8")
        const startInode = await readFile(join(directory, "start-inode"), "utf8")
        expect(indexInode).toMatch(/^\d+\n$/)
        expect(indexInode === startInode).toBe(!shared)
        if (shared) {
          const [canonical, checkout] = await Promise.all([
            Bun.file(source).stat(),
            Bun.file(join(directory, "README.md")).stat(),
          ])
          expect(canonical?.ino).not.toBe(checkout?.ino)
        }
      }
      const releaseWriter = async (directory: string) => {
        await writeFile(join(directory, "release-writer"), "go")
        const deadline = Date.now() + 5_000
        while (Date.now() < deadline && !(await Bun.file(join(directory, "writer-done")).exists()))
          await Bun.sleep(20)
        expect(await Bun.file(join(directory, "writer-done")).exists()).toBe(true)
        expect(await readFile(join(directory, "README.md"), "utf8")).toBe(lateTracked)
        expect(await readFile(source, "utf8")).toBe(sourceContents)
      }
      const cleanStartedTree = async (directory: string) => {
        await writeFile(join(directory, "README.md"), sourceContents)
        await unlink(join(directory, "start-count"))
        await unlink(join(directory, "start-created.txt"))
        await unlink(join(directory, "index-inode"))
        await unlink(join(directory, "start-inode"))
        await unlink(join(directory, "release-writer"))
        await unlink(join(directory, "writer-done"))
        await rm(join(directory, "build"), { recursive: true, force: true })
      }
      const nativeCreate = (name: string) =>
        client.worktree.create({
          projectID: project.id,
          from: root,
          branch: requestedRef,
          directory: worktreeRoot,
          name,
        })

      const occupied = join(worktreeRoot, "desktop")
      await mkdir(occupied)
      const desktop = await nativeCreate("desktop")
      expect(desktop.directory).toBe(join(worktreeRoot, "desktop-2"))
      expect((await $`git -C ${desktop.directory} rev-parse HEAD`.text()).trim()).toBe(requestedRef)
      expect(
        (await client.worktree.list({ projectID: project.id })).some(
          (tree) => tree.directory === desktop.directory && tree.strategy === "git",
        ),
      ).toBe(true)
      await verifyStartedTree(desktop.directory)
      await expect(
        client.worktree.remove({
          projectID: project.id,
          directory: desktop.directory,
          force: false,
        }),
      ).rejects.toMatchObject({ data: { forceRequired: true } })

      const repository = new TaskRepository(fixture.databasePath, root)
      const host = nativeHost(
        {
          app: { version: fixture.version },
          location: { directory: root, project: { id: project.id, canonical: root } },
          options: config,
          worktree: {
            create: (input: Parameters<typeof client.worktree.create>[0]) =>
              Effect.tryPromise(async () => {
                if (prepareCapturedStartRace) {
                  const prepare = prepareCapturedStartRace
                  prepareCapturedStartRace = undefined
                  await prepare()
                }
                return client.worktree.create(input)
              }),
            list: (input: Parameters<typeof client.worktree.list>[0]) =>
              Effect.tryPromise(() => client.worktree.list(input)),
          },
        } as unknown as Plugin.Context,
        repository,
      )
      const taskTree = await host.worktree({
        directory: join(worktreeRoot, "task"),
        base: requestedRef,
      })
      expect(taskTree).toBe(join(worktreeRoot, "task"))
      expect((await $`git -C ${taskTree} rev-parse HEAD`.text()).trim()).toBe(requestedRef)
      await verifyStartedTree(taskTree)

      await releaseWriter(desktop.directory)
      await releaseWriter(taskTree)

      const raceHook = (
        await $`git -C ${root} rev-parse --path-format=absolute --git-path hooks/post-checkout`.text()
      ).trim()
      const raceEntered = join(fixture.state, "captured-start-race-entered")
      const raceRelease = join(fixture.state, "captured-start-race-release")
      const capturedEmptyCacheStart = [
        "set -eu",
        `test "$OPENCODE_WORKTREE_BASE" = ${shellQuote(root)}`,
        'test "$OPENCODE_WORKTREE_PATH" = "$PWD"',
        'cmp "$OPENCODE_WORKTREE_BASE/README.md" "$OPENCODE_WORKTREE_PATH/README.md"',
        'test ! -e "$OPENCODE_WORKTREE_PATH/build/deps/value"',
        "git ls-files --debug -- README.md | awk '/ino:/ { print $4 }' > index-inode",
        "ls -i README.md | awk '{ printf \"%.0f\\n\", $1 % 4294967296 }' > start-inode",
        `printf '%s\\n' ${shellQuote(started.trimEnd())} >> "$OPENCODE_WORKTREE_PATH/start-count"`,
        `printf '%s\\n' ${shellQuote(startTracked.trimEnd())} > "$OPENCODE_WORKTREE_PATH/README.md"`,
        `printf '%s\\n' 'created by start' > "$OPENCODE_WORKTREE_PATH/start-created.txt"`,
        'rm -rf "$OPENCODE_WORKTREE_PATH/build/deps"',
        `/bin/sh ${shellQuote(writerScript)} "$OPENCODE_WORKTREE_PATH" </dev/null >/dev/null 2>&1 &`,
      ].join("\n")
      await client.project.update({ projectID: project.id, commands: { start: "" } })
      prepareCapturedStartRace = async () => {
        // Install the gating hook only after the initial no-start observation. It removes
        // itself, so the metadata fence (not either hook check) must refuse cache seeding.
        await mkdir(dirname(raceHook), { recursive: true })
        await writeFile(
          raceHook,
          [
            "#!/bin/sh",
            "set -eu",
            `printf entered > ${shellQuote(raceEntered)}`,
            `rm -f ${shellQuote(raceHook)}`,
            `while [ ! -e ${shellQuote(raceRelease)} ]; do sleep 0.02; done`,
            "",
          ].join("\n"),
        )
        await chmod(raceHook, 0o755)
        await client.project.update({
          projectID: project.id,
          commands: { start: capturedEmptyCacheStart },
        })
      }
      const raceCreation = host.worktree({
        directory: join(worktreeRoot, "captured-start-race"),
        base: requestedRef,
      })
      await waitFor(
        async () => (await Bun.file(raceEntered).exists()) || undefined,
        "captured-start race hook",
      )
      await client.project.update({ projectID: project.id, commands: { start: "" } })
      await writeFile(raceRelease, "continue")
      const raceTree = await raceCreation
      expect(await readFile(join(raceTree, "start-count"), "utf8")).toBe(started)
      expect(await readFile(join(raceTree, "README.md"), "utf8")).toBe(startTracked)
      expect(await readFile(join(raceTree, "start-created.txt"), "utf8")).toBe("created by start\n")
      expect(await Bun.file(join(raceTree, "build/deps/value")).exists()).toBe(false)
      expect(await readFile(source, "utf8")).toBe(sourceContents)
      await releaseWriter(raceTree)
      await cleanStartedTree(raceTree)
      await client.worktree.remove({
        projectID: project.id,
        directory: raceTree,
        force: false,
      })
      await unlink(raceHook).catch(() => undefined)
      await lifecycle.restart()

      await client.project.update({
        projectID: project.id,
        commands: {
          start: `printf '%s\\n' 'force-confirmation edit' > "$OPENCODE_WORKTREE_PATH/README.md"`,
        },
      })
      const forceConfirmation = await nativeCreate("force-confirmation")
      const forceConfirmationFile = join(forceConfirmation.directory, "README.md")
      expect(await readFile(forceConfirmationFile, "utf8")).toBe("force-confirmation edit\n")
      expect(await readFile(source, "utf8")).toBe(sourceContents)
      await expect(
        client.worktree.remove({
          projectID: project.id,
          directory: forceConfirmation.directory,
          force: false,
        }),
      ).rejects.toMatchObject({ data: { forceRequired: true } })
      expect(await readFile(forceConfirmationFile, "utf8")).toBe("force-confirmation edit\n")
      expect(
        (await client.worktree.list({ projectID: project.id })).some(
          (tree) => tree.directory === forceConfirmation.directory && tree.strategy === "git",
        ),
      ).toBe(true)
      await client.worktree.remove({
        projectID: project.id,
        directory: forceConfirmation.directory,
        force: true,
      })
      expect(
        (await client.worktree.list({ projectID: project.id })).some(
          (tree) => tree.directory === forceConfirmation.directory,
        ),
      ).toBe(false)
      expect(await Bun.file(forceConfirmationFile).exists()).toBe(false)

      await client.project.update({
        projectID: project.id,
        commands: {
          start: "set -eu\nprintf 'failed\\n' >> \"$OPENCODE_WORKTREE_PATH/start-count\"\nexit 23",
        },
      })
      await expect(nativeCreate("failed")).rejects.toThrow()
      const failedTree = join(worktreeRoot, "failed")
      if (autoRemovesFailedStartWorktree(fixture.version)) {
        // The host cleaned up the failed start: worktree directory and registry row removed.
        expect(await directoryExists(failedTree)).toBe(false)
        expect(
          (await client.worktree.list({ projectID: project.id })).some(
            (tree) => tree.directory === failedTree,
          ),
        ).toBe(false)
      } else {
        expect(await readFile(join(failedTree, "start-count"), "utf8")).toBe("failed\n")
        expect(
          (await client.worktree.list({ projectID: project.id })).some(
            (tree) => tree.directory === failedTree && tree.strategy === "git",
          ),
        ).toBe(true)
        await client.worktree.remove({
          projectID: project.id,
          directory: failedTree,
          force: true,
        })
      }

      await client.project.update({
        projectID: project.id,
        commands: { start: startCommand },
      })
      const installSelfRemovingHook = async (name: string) => {
        const hook = (
          await $`git -C ${root} rev-parse --path-format=absolute --git-path ${`hooks/${name}`}`.text()
        ).trim()
        await mkdir(dirname(hook), { recursive: true })
        await writeFile(
          hook,
          `#!/bin/sh\nset -eu\nprintf hook > "$PWD/checkout-hook-ran"\nrm -- ${shellQuote(hook)}\n`,
        )
        await chmod(hook, 0o755)
        return hook
      }
      for (const name of ["post-checkout", "post-index-change"]) {
        const hook = await installSelfRemovingHook(name)
        const unsafe = await nativeCreate(`unsafe-${name}`)
        expect(await readFile(join(unsafe.directory, "checkout-hook-ran"), "utf8")).toBe("hook")
        await verifyStartedTree(unsafe.directory, false)
        await releaseWriter(unsafe.directory)
        await client.worktree.remove({
          projectID: project.id,
          directory: unsafe.directory,
          force: true,
        })
        expect(await Bun.file(hook).exists()).toBe(false)
      }

      const referenceHookLog = join(fixture.state, "reference-transaction-hook.log")
      const referenceHook = (
        await $`git -C ${root} rev-parse --path-format=absolute --git-path hooks/reference-transaction`.text()
      ).trim()
      await mkdir(dirname(referenceHook), { recursive: true })
      await writeFile(
        referenceHook,
        `#!/bin/sh\nset -eu\nprintf '%s\\n' "$PWD" >> ${shellQuote(referenceHookLog)}\n`,
      )
      await chmod(referenceHook, 0o755)
      const unsafeReference = await nativeCreate("unsafe-reference-transaction")
      const referenceHookDirectories = (await readFile(referenceHookLog, "utf8")).trim().split("\n")
      expect(referenceHookDirectories).toContain(root)
      expect(referenceHookDirectories).toContain(unsafeReference.directory)
      await verifyStartedTree(unsafeReference.directory, false)
      await releaseWriter(unsafeReference.directory)
      await cleanStartedTree(unsafeReference.directory)
      await client.worktree.remove({
        projectID: project.id,
        directory: unsafeReference.directory,
        force: false,
      })

      await client.project.update({ projectID: project.id, commands: { start: "" } })
      await writeFile(referenceHookLog, "")
      const unsafeReferenceTask = await host.worktree({
        directory: join(worktreeRoot, "unsafe-reference-task"),
        base: requestedRef,
      })
      const taskHookDirectories = (await readFile(referenceHookLog, "utf8")).trim().split("\n")
      expect(taskHookDirectories).toContain(root)
      expect(taskHookDirectories).toContain(unsafeReferenceTask)
      expect(await Bun.file(join(unsafeReferenceTask, "build/deps/value")).exists()).toBe(false)
      await client.worktree.remove({
        projectID: project.id,
        directory: unsafeReferenceTask,
        force: false,
      })
      await unlink(referenceHook)

      // Test the self-removing hook independently of the persistent reference hook.
      await installSelfRemovingHook("post-index-change")
      const unsafeTask = await host.worktree({
        directory: join(worktreeRoot, "unsafe-task"),
        base: requestedRef,
      })
      expect(await readFile(join(unsafeTask, "checkout-hook-ran"), "utf8")).toBe("hook")
      expect(await Bun.file(join(unsafeTask, "build/deps/value")).exists()).toBe(false)
      await unlink(join(unsafeTask, "checkout-hook-ran"))
      await client.worktree.remove({
        projectID: project.id,
        directory: unsafeTask,
        force: false,
      })

      await linkedCheckoutWriter(
        root,
        () =>
          host.worktree({
            directory: join(worktreeRoot, "linked-checkout-writer"),
            base: requestedRef,
          }),
        (directory) => client.worktree.remove({ projectID: project.id, directory, force: true }),
      )

      const desktopWithoutStart = await nativeCreate("desktop-without-start")
      expect(await Bun.file(join(desktopWithoutStart.directory, "build/deps/value")).exists()).toBe(
        false,
      )
      expect(
        (await client.worktree.list({ projectID: project.id })).some(
          (tree) => tree.directory === desktopWithoutStart.directory && tree.strategy === "git",
        ),
      ).toBe(true)
      await client.worktree.remove({
        projectID: project.id,
        directory: desktopWithoutStart.directory,
        force: false,
      })
      const taskWithoutStart = await host.worktree({
        directory: join(worktreeRoot, "task-without-start"),
        base: requestedRef,
      })
      const taskCache = join(taskWithoutStart, "build/deps/value")
      if (supportsCacheSeed) {
        expect(await readFile(taskCache, "utf8")).toBe("source cache")
        await writeFile(taskCache, "task-only cache")
        expect(await readFile(taskCache, "utf8")).toBe("task-only cache")
      } else {
        expect(await Bun.file(taskCache).exists()).toBe(false)
      }
      expect(await readFile(join(root, "build/deps/value"), "utf8")).toBe("source cache")
      expect(
        (await client.worktree.list({ projectID: project.id })).some(
          (tree) => tree.directory === taskWithoutStart && tree.strategy === "git",
        ),
      ).toBe(true)
      await client.worktree.remove({
        projectID: project.id,
        directory: taskWithoutStart,
        force: true,
      })

      const setSharing = settingsFromAnotherProject(
        client,
        join(fixture.state, "caller"),
        projectKey,
      )
      await setSharing(false)
      await client.project.update({ projectID: project.id, commands: { start: "" } })
      const custom = await nativeCreate("custom")
      const ownerOf = async (directory: string) =>
        (await client.worktree.list({ projectID: project.id })).find(
          (tree) => tree.directory === directory,
        )?.strategy
      expect(await ownerOf(custom.directory)).toBe("fixture-custom")
      await setSharing(true)
      await client.worktree.refresh({ projectID: project.id })
      expect(await ownerOf(custom.directory)).toBe("fixture-custom")
      const reenabled = await nativeCreate("reenabled")
      expect(await ownerOf(reenabled.directory)).toBe("git")
      await client.worktree.remove({
        projectID: project.id,
        directory: custom.directory,
        force: false,
      })
      await client.worktree.remove({
        projectID: project.id,
        directory: reenabled.directory,
        force: false,
      })
      await setSharing(false)
      await lifecycle.restart()

      for (const directory of [desktop.directory, taskTree]) {
        await expect(
          client.worktree.remove({
            projectID: project.id,
            directory,
            force: false,
          }),
        ).rejects.toThrow()
        expect(await readFile(join(directory, "README.md"), "utf8")).toBe(lateTracked)
        await cleanStartedTree(directory)
        await client.worktree.remove({
          projectID: project.id,
          directory,
          force: false,
        })
      }

      const disabled = await nativeCreate("disabled")
      expect(await ownerOf(disabled.directory)).toBe("fixture-custom")
      await client.worktree.remove({
        projectID: project.id,
        directory: disabled.directory,
        force: false,
      })
      await rm(occupied, { recursive: true, force: true })
      expect(fixture.provider.modelRequests).toHaveLength(0)
      repository.close()
    },
    undefined,
    "sample",
    config,
  )
})

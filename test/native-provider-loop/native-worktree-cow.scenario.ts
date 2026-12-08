import { expect, test } from "bun:test"
import { $ } from "bun"
import { constants } from "node:fs"
import { copyFile, mkdir, readFile, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { nativeHost } from "../../src/runner/native.ts"
import type { TaskRepository } from "../../src/storage.ts"
import { withNativeServer } from "./native-server.fixture.ts"

test("native copy-on-write checkout survives a restart", async () => {
  const config = {
    worktreeCopyOnWrite: { caches: ["build/deps"] },
    async setup(root: string) {
      await writeFile(join(root, ".gitignore"), "build/\n")
      await $`git -C ${root} add .gitignore`.quiet()
      await $`git -C ${root} commit -qm "test: ignore the dependency cache"`.quiet()
      await mkdir(join(root, "build/deps"), { recursive: true })
      await writeFile(join(root, "build/deps", "value"), "cached")
    },
  }
  await withNativeServer(
    async (client, fixture, lifecycle) => {
      const root = fixture.root
      const source = join(root, "README.md")
      await client.skill.list({ location: { directory: root } })
      const project = (await client.project.list()).find((p) => p.canonical === root)!
      const supportsClone = await copyFile(
        source,
        join(fixture.state, "clone-probe"),
        constants.COPYFILE_FICLONE_FORCE,
      ).then(
        () => true,
        () => false,
      )
      const request = {
        projectID: project.id,
        from: root,
        branch: (await $`git -C ${root} rev-parse HEAD`.text()).trim(),
        directory: root + ".worktrees",
        name: "proof",
      }
      const host = nativeHost(
        {
          app: { version: fixture.version },
          location: { directory: root, project: { id: project.id, canonical: root } },
          options: config,
          worktree: {
            create: (args: Parameters<typeof client.worktree.create>[0]) =>
              Effect.tryPromise(() => client.worktree.create(args)),
            list: (args: Parameters<typeof client.worktree.list>[0]) =>
              Effect.tryPromise(() => client.worktree.list(args)),
          },
        } as unknown as Plugin.Context,
        { projectDirectory: root } as TaskRepository,
      )
      const create = () =>
        host.worktree({ directory: join(request.directory, request.name), base: request.branch })
      const tree = await create()
      expect(tree).toBe(join(request.directory, "proof"))
      expect(await client.worktree.list({ projectID: project.id })).toContainEqual({
        directory: tree,
        strategy: "git",
      })
      const contents = await readFile(source, "utf8")
      expect(await readFile(join(tree, "README.md"), "utf8")).toBe(contents)
      if (supportsClone) {
        expect(await readFile(join(tree, "build/deps", "value"), "utf8")).toBe("cached")
        await writeFile(join(tree, "build/deps", "value"), "worker")
        expect(await readFile(join(root, "build/deps", "value"), "utf8")).toBe("cached")
      }
      await writeFile(join(tree, "README.md"), "worker edit")
      expect(await readFile(source, "utf8")).toBe(contents)
      await lifecycle.restart()
      await expect(
        client.worktree.remove({ projectID: project.id, directory: tree, force: false }),
      ).rejects.toThrow()
      expect(await readFile(join(tree, "README.md"), "utf8")).toBe("worker edit")
      await writeFile(join(tree, "README.md"), contents)
      await client.worktree.remove({ projectID: project.id, directory: tree, force: false })
      await writeFile(source, "uncommitted local edit")
      const retry = await create()
      expect(await readFile(join(retry, "README.md"), "utf8")).toBe(contents)
      expect(await Bun.file(join(retry, "build/deps", "value")).exists()).toBe(false)
      await client.worktree.remove({ projectID: project.id, directory: retry, force: false })
      await writeFile(source, contents)
      if (supportsClone) await unlink(join(fixture.state, "clone-probe"))
      expect(fixture.provider.modelRequests).toHaveLength(0)
    },
    undefined,
    "sample",
    config,
  )
})

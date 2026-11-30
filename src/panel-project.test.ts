import { expect, test } from "bun:test"
import { resolvePanelProject } from "./panel-project.ts"

test("a removed worker worktree resolves durable panel data through the canonical project", async () => {
  const calls: string[] = []
  const client = {
    location: {
      get: async () => {
        throw new Error("LocationNotFoundError")
      },
    },
    project: { list: async () => [{ id: "project", canonical: "/repo" }] },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        calls.push(sessionID)
        return { projectID: "project" }
      },
    },
  }
  const signal = new AbortController().signal
  expect(await resolvePanelProject(client, "/repo.worktrees/removed", signal, "worker")).toEqual({
    project: "/repo",
    projectID: "project",
  })
  expect(calls).toEqual([])
  expect(
    await resolvePanelProject(client, "/old-native-worktree/removed", signal, "historical-worker"),
  ).toEqual({ project: "/repo", projectID: "project" })
  expect(calls).toEqual(["historical-worker"])
})

test("an unowned historical directory cannot select another project's data", async () => {
  const client = {
    project: { list: async () => [{ id: "other", canonical: "/other" }] },
    session: { get: async () => ({ projectID: "missing" }) },
  }
  await expect(
    resolvePanelProject(client, "/old/removed", new AbortController().signal, "worker"),
  ).rejects.toThrow("No known OpenCode project owns")
})

test("a session in a run's folder reads its Automata's project, and no other folder may name one", async () => {
  const folder =
    "/data/automata/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"
  const client = (metadata?: Record<string, unknown>) => ({
    project: {
      list: async () => [
        { id: "project", canonical: "/repo" },
        { id: "scratch", canonical: folder },
        { id: "other", canonical: "/other" },
      ],
    },
    session: { get: async () => ({ projectID: "scratch", metadata }) },
  })
  const resolve = (directory: string, metadata?: Record<string, unknown>) =>
    resolvePanelProject(client(metadata), directory, new AbortController().signal, "run")
  const named = { lazersAutomataProject: "/repo" }
  const owner = { project: "/repo", projectID: "project" }
  expect(await resolve(folder, named)).toEqual(owner)
  expect(await resolve(`${folder}/nested`, named)).toEqual(owner)
  expect(await resolve(`C:${folder.replaceAll("/", "\\")}\\nested`, named)).toEqual(owner)
  const own = { project: folder, projectID: "scratch" }
  expect(await resolve(folder)).toEqual(own)
  expect(await resolve(folder, { lazersAutomataProject: "/unknown" })).toEqual(own)
  expect(await resolve("/other", named)).toEqual({ project: "/other", projectID: "other" })
})

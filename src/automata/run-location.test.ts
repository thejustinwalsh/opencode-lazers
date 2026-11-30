import { afterEach, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdirSync } from "node:fs"
import plugin from "../index.ts"
import { loadedProjectDirectories } from "../core/registry.ts"
import { registerProject } from "../project-key.ts"
import { at, automataFixture } from "./automata.fixture.ts"
import { runOfLocation } from "./run-location.ts"

const open: ReturnType<typeof automataFixture>[] = []
afterEach(() => {
  while (open.length) open.pop()!.close()
})

async function onDemandRun() {
  const f = automataFixture()
  open.push(f)
  const id = await f.create({ location: { kind: "on-demand" } })
  f.clock.now = at("2026-11-29T09:00:00Z")
  await f.engine.tick()
  const run = f.runs(id)[0]!
  return { f, run, directory: f.store.location(run.id)!.directory }
}

const tables = (f: ReturnType<typeof automataFixture>) =>
  f.repository.read((db) =>
    Object.fromEntries(
      db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all()
        .map(({ name }) => [
          name,
          db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM "${name}"`).get()!.n,
        ]),
    ),
  )

test("the plugin in a run's folder registers the agent and its tool, and stores nothing", async () => {
  const { f, run, directory } = await onDemandRun()
  const before = tables(f)
  type Tool = {
    name: string
    execute(input: unknown, call: unknown): Effect.Effect<{ output: unknown }>
  }
  const added: Tool[] = []
  const agents: string[] = []
  const hooks: string[] = []
  const touched = new Set<string>()
  const ctx = {
    options: { dataDirectory: `${f.root}/data` },
    location: { directory, project: { id: "directory-x", canonical: directory, directory } },
    agent: {
      transform: (edit: (editor: unknown) => void) =>
        Effect.sync(() =>
          edit({
            update: (id: string, change: (agent: object) => void) => {
              agents.push(id)
              change({})
            },
          }),
        ),
    },
    tool: {
      transform: (edit: (editor: unknown) => void) =>
        Effect.sync(() => edit({ add: (tool: Tool) => added.push(tool) })),
    },
    permission: { assert: () => Effect.succeed(undefined) },
    session: {
      get: () => Effect.succeed({ location: { directory } }),
      hook: (name: string) => Effect.sync(() => void hooks.push(name)),
    },
  }
  const guarded = new Proxy(ctx, {
    get(target, key) {
      touched.add(String(key))
      return Reflect.get(target, key)
    },
  })
  const output = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* plugin.effect(guarded as never) as Effect.Effect<void>
        const [tool] = added
        return (yield* tool!.execute(
          { mode: "save-artifact", name: "n.md", content: "# N", limit: 20 },
          { sessionID: run.session_id, agent: "lazers-automata" },
        )).output
      }),
    ),
  )
  expect(output).toEqual({ name: "n.md", revision: 1, changed: true })
  expect(agents).toEqual(["lazers-automata"])
  expect(added.map((tool) => tool.name)).toEqual(["lz-automata"])
  // What keeps a stopped run stopped.
  expect(hooks).toEqual(["context"])
  // No RPC, stream, project core or storage key of a project's own.
  for (const surface of ["rpc", "storage", "event", "worktree"])
    expect(touched.has(surface)).toBe(false)
  expect(loadedProjectDirectories()).not.toContain(directory)
  expect(tables(f)).toEqual({
    ...before,
    automata_artifacts: 1,
    automata_artifact_revisions: 1,
    automata_artifact_chunks: 1,
  })
})

test("only a run's own folder is one, by its recorded or its real path", async () => {
  const { f, run, directory } = await onDemandRun()
  expect(runOfLocation(f.path, directory)).toEqual({ automataID: run.automata_id, runID: run.id })
  expect(runOfLocation(f.path, `${directory}/nested`)).toMatchObject({ runID: run.id })
  expect(runOfLocation(f.path, f.project)).toBeUndefined()
  expect(runOfLocation(f.path, `${f.root}/data/automata`)).toBeUndefined()
  expect(runOfLocation(f.path, `${f.root}/data/automata-other/a/b`)).toBeUndefined()
})

test("a run's folder never becomes a LAZERS project; another folder still does", async () => {
  const { f, directory } = await onDemandRun()
  const projects = () => tables(f).lazers_projects
  const before = projects()
  await registerProject(f.repository, { directory, opencodeProjectID: "directory-x" })
  expect(projects()).toBe(before)
  const other = `${f.root}/other`
  mkdirSync(other)
  await registerProject(f.repository, { directory: other, opencodeProjectID: "other" })
  expect(projects()).toBe(before! + 1)
})

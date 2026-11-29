import { afterEach, expect, test } from "bun:test"
import { Effect, Scope } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ProjectSetupSummarySchema } from "../../src/projects/contract.ts"
import type { ProjectProfile } from "../../src/projects/profile.ts"
import { activateRevision } from "../../src/projects/profile-store.ts"
import { ensureProjectOverviewSchema } from "../../src/projects/overview-store.ts"
import { registerProject } from "../../src/project-key.ts"
import { RunnerStore } from "../../src/runner/store.ts"
import { TaskRepository } from "../../src/storage.ts"
import { readFrame } from "../../src/streams/frame.ts"
import { base64ToBytes } from "../../src/streams/gui.ts"
import { readerPool } from "../../src/streams/pool.ts"
import { registerStreams } from "../../src/streams/rpc.ts"
import {
  projectProofColumns,
  projectRevisionColumns,
  projectRevisionDetail,
  projectSetupColumns,
} from "../../src/streams/sources/projects-ref.ts"
import { projectProofsSource, projectRevisionsSource } from "../../src/streams/sources/projects.ts"
import { streamColumns } from "../../src/streams/source.ts"

type Handler = (input: never, context: never) => Effect.Effect<unknown>
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const until = async (condition: () => boolean) => {
  for (let waited = 0; waited < 100 && !condition(); waited++) await Bun.sleep(20)
  expect(condition()).toBe(true)
}

function rows<C extends Parameters<typeof readFrame>[2]>(frame: { data: string }, columns: C) {
  const bytes = base64ToBytes(frame.data)
  const read = readFrame(bytes.buffer, bytes.byteOffset, columns)
  return Array.from({ length: read.header.count }, (_, index) => {
    const row = read.row(index)
    return Object.fromEntries(
      Object.keys(columns).map((column) => [column, (row as Record<string, unknown>)[column]]),
    )
  })
}

const changedCount = (emitted: unknown[], stream: string) =>
  emitted.filter(
    (event) =>
      Array.isArray(event) &&
      event[0] === "changed" &&
      typeof event[1] === "object" &&
      event[1] !== null &&
      "stream" in event[1] &&
      event[1].stream === stream,
  ).length

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "lazers-project-setup-summary-"))
  const path = join(directory, "tasks.sqlite")
  const alphaPath = join(directory, "alpha")
  const betaPath = join(directory, "beta")
  const repository = new TaskRepository(path, alphaPath)
  const betaRepository = new TaskRepository(path, betaPath)
  new RunnerStore(repository)
  new RunnerStore(betaRepository)
  ensureProjectOverviewSchema(repository)
  ensureProjectOverviewSchema(betaRepository)
  const alpha = await registerProject(repository, {
    directory: alphaPath,
    opencodeProjectID: "setup-alpha",
  })
  const beta = await registerProject(betaRepository, {
    directory: betaPath,
    opencodeProjectID: "setup-beta",
  })
  const alphaCode = repository.read(
    (db) =>
      db
        .query<{ code: string }, [string]>("SELECT code FROM lazers_projects WHERE key=?")
        .get(alpha.key)!.code,
  )
  const pool = readerPool(path, { workers: 1 })
  const handlers: Record<string, Handler> = {}
  const emitted: unknown[] = []
  const ctx = {
    rpc: {
      register: (_definition: unknown, given: Record<string, Handler>) => {
        Object.assign(handlers, given)
        return Effect.succeed({
          events: {
            emit: (name: string, data: unknown) => Effect.sync(() => emitted.push([name, data])),
          },
        })
      },
    },
  }
  const scope = Effect.runSync(Scope.make())
  await Effect.runPromise(
    registerStreams(ctx as never, { databasePath: path, pool }).pipe(Scope.provide(scope)),
  )
  const call = (name: string, input: unknown) =>
    Effect.runPromise(
      handlers[name]!(
        input as never,
        {
          error: (type: string) => ({ type }),
        } as never,
      ),
    )
  cleanups.push(async () => {
    await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never))
    await pool.close()
    betaRepository.close()
    repository.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return { repository, alpha, alphaCode, beta, call, emitted }
}

const profile: ProjectProfile = {
  toolchains: [],
  verify: [{ id: "check", command: "bun test" }],
  fix: [],
  env: [],
  audit: "fallow",
  source: { include: ["src/**"], exclude: [] },
}
const proof = (key: string, outcome: "proven" | "failed" | "not-run", ranAt: number) => ({
  key,
  command: "bun test",
  outcome,
  exitCode: outcome === "failed" ? 1 : outcome === "proven" ? 0 : null,
  timedOut: false,
  durationMs: 10,
  stdoutTail: outcome === "proven" ? "passed" : "",
  stderrTail: outcome === "failed" ? "historical failure" : "",
  ranAt,
})

test("registered projects.setup reads stay compact, project-scoped, and live", async () => {
  const f = await fixture()
  const alphaOpen = {
    stream: "setup-alpha",
    source: "projects.setup",
    filter: { key: f.alpha.key },
    order: "key",
    window: 1,
  }
  const betaOpen = { ...alphaOpen, stream: "setup-beta", filter: { key: f.beta.key } }
  const alphaFrame = (await f.call("open", alphaOpen)) as { data: string }
  const betaFrame = (await f.call("open", betaOpen)) as { data: string }
  expect(rows(alphaFrame, projectSetupColumns)[0]).toMatchObject({
    key: f.alpha.key,
    code: f.alphaCode,
    checkouts: [f.repository.projectDirectory],
    state: "no-profile",
    revision: null,
    proofDate: null,
    proofCounts: { total: 0, proven: 0, failed: 0, notRun: 0 },
  })
  expect(rows(betaFrame, projectSetupColumns)[0]).toMatchObject({
    key: f.beta.key,
    state: "no-profile",
  })
  expect(Object.keys(projectSetupColumns)).not.toContain("payload")
  expect(Object.keys(projectSetupColumns)).not.toContain("stdout_tail")
  expect(Object.keys(projectSetupColumns)).not.toContain("history")

  const alphaChanges = changedCount(f.emitted, "setup-alpha")
  activateRevision(f.repository, {
    projectKey: f.alpha.key,
    profile,
    author: { kind: "owner" },
    reason: "first setup",
    proofs: [
      proof("verify:check", "proven", 10),
      proof("install:0", "failed", 20),
      proof("fix:0", "not-run", 15),
    ],
  })
  await until(() => changedCount(f.emitted, "setup-alpha") > alphaChanges)
  const updated = (await f.call("read", { stream: "setup-alpha" })) as { data: string }
  const summary = ProjectSetupSummarySchema.parse(rows(updated, projectSetupColumns)[0])
  expect(summary).toEqual({
    key: f.alpha.key,
    code: f.alphaCode,
    name: "alpha",
    checkouts: [f.repository.projectDirectory],
    state: "active",
    revision: 1,
    proofDate: 20,
    proofCounts: { total: 3, proven: 1, failed: 1, notRun: 1 },
  })
  const unchangedBeta = (await f.call("read", { stream: "setup-beta" })) as { data: string }
  expect(rows(unchangedBeta, projectSetupColumns)[0]).toMatchObject({
    key: f.beta.key,
    state: "no-profile",
    revision: null,
  })

  const activeRevision = (await f.call("open", {
    stream: "setup-detail",
    source: projectRevisionsSource.name,
    filter: { key: f.alpha.key, state: "active" },
    order: "newest",
    window: 1,
  })) as { data: string }
  const details = rows(activeRevision, {
    ...projectRevisionColumns,
    ...projectRevisionDetail,
  } as const)[0]!
  expect(details.payload).toEqual(profile)
  const revisionID = Number(details.id)
  const proofDetails = (await f.call("open", {
    stream: "setup-proof-detail",
    source: projectProofsSource.name,
    filter: { revisionID },
    order: "recorded",
    window: 16,
  })) as { data: string }
  const fullProofs = rows(proofDetails, projectProofColumns)
  expect(fullProofs[1]).toMatchObject({
    outcome: "failed",
    stderr_tail: "historical failure",
  })

  const beforeCorruption = changedCount(f.emitted, "setup-alpha")
  f.repository.atomic((db) =>
    db.query("UPDATE lazers_profile_revisions SET payload='{' WHERE id=?").run(revisionID),
  )
  await until(() => changedCount(f.emitted, "setup-alpha") > beforeCorruption)
  const unreadable = (await f.call("read", { stream: "setup-alpha" })) as { data: string }
  expect(rows(unreadable, projectSetupColumns)[0]).toMatchObject({
    state: "invalid-unreadable",
    revision: 1,
    proofCounts: { failed: 1 },
  })

  await expect(
    f.call("open", { ...alphaOpen, stream: "bad-source", source: "projects.missing" }),
  ).rejects.toMatchObject({ type: "stream_failed" })
})

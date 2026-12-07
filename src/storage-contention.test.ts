import { afterEach, expect, test } from "bun:test"
import { Database, SQLiteError } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { OperatorScope } from "./projects/operator-access.ts"
import { readerPool } from "./streams/pool.ts"
import { createStreamsService } from "./streams/rpc.ts"
import {
  SQLITE_BUSY_TIMEOUT_MS,
  TaskRepository,
  acquireSharedConnection,
  sharedConnectionCount,
} from "./storage.ts"
import { ModelEvidenceStore } from "./models/source-store.ts"
import {
  decisionViewKey,
  ensureDecisionViewSchema,
  openDecisionView,
  storedView,
} from "./models/decision-store.ts"
import type { DecisionViewCall } from "./models/decision-view-build.ts"
import { StoredDecisionViewRequestSchema } from "./models/decision-view-build.ts"
import { registerDecisionViewOpener } from "./models/decision-view-registry.ts"
import { DecisionViews } from "./models/decision-views.ts"

const directories: string[] = []
const locks: Database[] = []
const repos: TaskRepository[] = []
const asyncCleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of asyncCleanups.splice(0)) await cleanup()
  for (const lock of locks.splice(0)) {
    try {
      lock.exec("ROLLBACK")
    } catch {
      // Lock may already be rolled back or closed; cleanup continues.
    }
    lock.close()
  }
  for (const repository of repos.splice(0)) repository.close()
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "lazers-contention-"))
  directories.push(dir)
  const path = join(dir, "tasks.db")
  const repository = new TaskRepository(path, "/repo")
  repos.push(repository)
  repository.atomic((db) => db.exec("CREATE TABLE IF NOT EXISTS probe (n INTEGER)"))
  /** A second connection holding the write lock, as another plugin instance or CLI would. */
  const lock = new Database(path, { strict: true })
  locks.push(lock)
  lock.exec("BEGIN IMMEDIATE")
  return { repository, lock }
}

test("read() completes without waiting while another connection holds the write lock", () => {
  const { repository } = fixture()
  const started = performance.now()
  const count = repository.read((db) => db.query("SELECT count(*) AS c FROM probe").get())
  expect(count).toEqual({ c: 0 })
  expect(performance.now() - started).toBeLessThan(40)
})

test("sync atomic() fails fast instead of sleeping for seconds", () => {
  const { repository } = fixture()
  const started = performance.now()
  expect(() => repository.atomic((db) => db.exec("INSERT INTO probe VALUES (1)"))).toThrow()
  // Bound by "well under a second", not exact SQLite timing, so a loaded machine can't flake it.
  expect(performance.now() - started).toBeLessThan(SQLITE_BUSY_TIMEOUT_MS * 3)
})

test("atomicAsync() yields to the event loop while retrying and succeeds after release", async () => {
  const { repository, lock } = fixture()
  let ticks = 0
  const timer = setInterval(() => ticks++, 5)
  setTimeout(() => lock.exec("COMMIT"), 200)
  try {
    await repository.atomicAsync((db) => db.exec("INSERT INTO probe VALUES (1)"))
  } finally {
    clearInterval(timer)
  }
  expect(ticks).toBeGreaterThan(5)
  expect(repository.read((db) => db.query("SELECT count(*) AS c FROM probe").get())).toEqual({
    c: 1,
  })
})

test("atomicAsync() surfaces StorageBusyError after its deadline", async () => {
  const { repository } = fixture()
  let ticks = 0
  const timer = setInterval(() => ticks++, 5)
  try {
    await expect(
      repository.atomicAsync((db) => db.exec("INSERT INTO probe VALUES (1)"), { deadlineMs: 150 }),
    ).rejects.toThrow(/Retry this call/)
  } finally {
    clearInterval(timer)
  }
  expect(ticks).toBeGreaterThan(3)
})

test("instances on one path share a single connection; the last release closes it", () => {
  const dir = mkdtempSync(join(tmpdir(), "lazers-shared-"))
  directories.push(dir)
  const path = join(dir, "tasks.db")
  const before = sharedConnectionCount()
  const first = new TaskRepository(path, "/repo")
  const second = new TaskRepository(path, "/other")
  expect(sharedConnectionCount()).toBe(before + 1)
  expect(first.read((db) => db)).toBe(second.read((db) => db))
  const models = new ModelEvidenceStore(path, "/repo")
  expect(sharedConnectionCount()).toBe(before + 1)
  first.close()
  first.close()
  models.close()
  expect(second.read((db) => db.query("SELECT 1 AS one").get())).toEqual({ one: 1 })
  second.close()
  expect(sharedConnectionCount()).toBe(before)
  // A later instance opens a fresh connection and still sees the data.
  const again = new TaskRepository(path, "/repo")
  repos.push(again)
  expect(sharedConnectionCount()).toBe(before + 1)
})

test("readonly connections are shared per path, separate from the writer", () => {
  const dir = mkdtempSync(join(tmpdir(), "lazers-shared-ro-"))
  directories.push(dir)
  const path = join(dir, "tasks.db")
  const repository = new TaskRepository(path, "/repo")
  repos.push(repository)
  const a = acquireSharedConnection(path, "readonly")
  const b = acquireSharedConnection(path, "readonly")
  expect(a.db).toBe(b.db)
  expect(a.db).not.toBe(repository.read((db) => db))
  a.release()
  expect(b.db.query("SELECT 1 AS one").get()).toEqual({ one: 1 })
  b.release()
  expect(() => b.db.query("SELECT 1").get()).toThrow()
})

test("a replaced database file is not served from a stale connection", () => {
  const dir = mkdtempSync(join(tmpdir(), "lazers-shared-stale-"))
  directories.push(dir)
  const path = join(dir, "tasks.db")
  const stale = new TaskRepository(path, "/repo")
  repos.push(stale)
  rmSync(path)
  rmSync(`${path}-wal`, { force: true })
  rmSync(`${path}-shm`, { force: true })
  const fresh = new TaskRepository(path, "/repo")
  repos.push(fresh)
  expect(fresh.read((db) => db)).not.toBe(stale.read((db) => db))
})

test("many interleaved in-process writers never see SQLITE_BUSY", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lazers-shared-writers-"))
  directories.push(dir)
  const path = join(dir, "tasks.db")
  const instances = Array.from({ length: 44 }, () => new TaskRepository(path, "/repo"))
  repos.push(...instances)
  instances[0]!.atomic((db) =>
    db.exec("CREATE TABLE IF NOT EXISTS w (instance INTEGER, n INTEGER)"),
  )
  await Promise.all(
    instances.map(async (repository, instance) => {
      for (let n = 0; n < 25; n++) {
        repository.atomic((db) => db.query("INSERT INTO w VALUES (?, ?)").run(instance, n))
        if (n % 5 === 0) await Bun.sleep(0)
        await repository.atomicAsync((db) =>
          db.query("INSERT INTO w VALUES (?, ?)").run(instance, 1000 + n),
        )
      }
    }),
  )
  expect(instances[0]!.read((db) => db.query("SELECT count(*) AS c FROM w").get())).toEqual({
    c: 44 * 50,
  })
})

const CONTENTION_PROJECT = "/contention-project"
const CONTENTION_DATASTORE = "contention-test-datastore"
const CONTENTION_REQUEST = StoredDecisionViewRequestSchema.parse({
  filters: { persona: null, taskKind: null, period: { from: null, to: null } },
})

const contentionOperatorScope: OperatorScope = {
  target: { kind: "all" },
  coverage: {
    datastore: { id: CONTENTION_DATASTORE, kind: "lazers-plugin-database" },
    sources: {
      tasks: "stored-projection",
      radar: "stored-projection",
      models: "stored-projection",
    },
    projects: [],
    gaps: [
      { kind: "other-datastores", status: "not-enumerated" },
      { kind: "native-location", status: "unavailable-when-unloaded" },
      { kind: "producer-freshness", status: "source-reported" },
    ],
  },
  directories: [CONTENTION_PROJECT],
}

function modelContentionFixture(
  options: {
    admissionDeadlineMs?: number
    onRoute?: () => void
  } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "lazers-model-contention-"))
  directories.push(directory)
  const path = join(directory, "tasks.sqlite")
  const repository = new TaskRepository(path, CONTENTION_PROJECT)
  repos.push(repository)
  const shared = acquireSharedConnection(path)
  ensureDecisionViewSchema(shared)
  const pool = readerPool(path, { workers: 1 })
  const builds: DecisionViewCall[] = []
  const views = new DecisionViews(
    path,
    {
      async view(_projectDirectory, call) {
        builds.push(call)
        return { unchanged: true, identity: call.known ?? "unchanged" }
      },
    },
    async () => {
      options.onRoute?.()
      return []
    },
  )
  const busyAttempt = Promise.withResolvers<void>()
  const unregister = registerDecisionViewOpener(CONTENTION_PROJECT, {
    datastoreID: CONTENTION_DATASTORE,
    ...(options.admissionDeadlineMs === undefined
      ? {}
      : { admissionDeadlineMs: options.admissionDeadlineMs }),
    open(request) {
      try {
        return views.open(CONTENTION_PROJECT, StoredDecisionViewRequestSchema.parse(request))
      } catch (error) {
        if (error instanceof SQLiteError && error.code === "SQLITE_BUSY") busyAttempt.resolve()
        throw error
      }
    },
    release: (viewID) => views.release(viewID),
  })
  let operatorScope = contentionOperatorScope
  const service = createStreamsService({
    pool,
    changed: () => {},
    context: {
      projectID: "contention-project",
      projectDirectory: CONTENTION_PROJECT,
      projectIds: (id) => [id],
      assertRead: async () => {},
      assertAction: async () => {},
    },
    resolveOperatorScope: () => operatorScope,
  })
  asyncCleanups.push(async () => {
    service.dispose()
    unregister()
    views.close()
    await pool.close()
    shared.release()
  })
  return {
    busyAttempt: busyAttempt.promise,
    builds,
    path,
    repository,
    service,
    unregister,
    views,
    changeScope: () => {
      operatorScope = { ...operatorScope, directories: [] }
    },
  }
}

function openModelView(
  service: ReturnType<typeof createStreamsService>,
  kind: "ordinary" | "pooled",
) {
  const input = {
    stream: kind,
    source: "models.view",
    filter: {
      projectDirectory: "/caller-controlled",
      sessionID: "session",
      view: CONTENTION_REQUEST,
      ...(kind === "pooled" ? { pooled: true } : {}),
    },
    order: "key",
    window: 1,
  }
  return kind === "ordinary" ? service.open(input) : service.openOperator(input, { kind: "all" })
}

function contentionViewID(repository: TaskRepository, projects?: string[]) {
  const key = decisionViewKey({
    ...CONTENTION_REQUEST,
    ...(projects ? { projects } : {}),
  })
  return repository.read(
    (db) =>
      db
        .query<{ id: number }, [string, string]>(
          "SELECT id FROM model_decision_views WHERE project_directory=? AND filter_key=?",
        )
        .get(CONTENTION_PROJECT, key)?.id,
  )
}

function beginContentionLock(path: string) {
  const lock = new Database(path, { strict: true })
  lock.exec("BEGIN IMMEDIATE")
  locks.push(lock)
  let released = false
  return {
    unlock() {
      if (released) return
      lock.exec("COMMIT")
      released = true
    },
  }
}

test.each(["ordinary", "pooled"] as const)(
  "%s Models stream admission retries a temporary external writer lock",
  async (kind) => {
    const { busyAttempt, builds, path, repository, service, views } = modelContentionFixture()
    const lock = beginContentionLock(path)
    let settled = false
    const opening = openModelView(service, kind).finally(() => {
      settled = true
    })
    void opening.catch(() => {})
    try {
      expect(await Promise.race([busyAttempt, opening])).toBeUndefined()
      expect(settled).toBe(false)
      expect(service.size).toBe(0)

      lock.unlock()
      await opening
      const id = contentionViewID(repository, kind === "pooled" ? [CONTENTION_PROJECT] : undefined)
      expect(id).toBeDefined()
      await views.settle()
      expect(builds).toHaveLength(1)
      expect(views.holders(id!)).toBe(1)
      expect(
        repository.read(
          (db) =>
            db
              .query<{ count: number }, [string, string]>(
                "SELECT COUNT(*) AS count FROM model_decision_views WHERE project_directory=? AND filter_key=?",
              )
              .get(
                CONTENTION_PROJECT,
                decisionViewKey({
                  ...CONTENTION_REQUEST,
                  ...(kind === "pooled" ? { projects: [CONTENTION_PROJECT] } : {}),
                }),
              )!.count,
        ),
      ).toBe(1)
      const unregisterReplacement = registerDecisionViewOpener(CONTENTION_PROJECT, {
        datastoreID: CONTENTION_DATASTORE,
        open: () => id!,
        release: () => {},
      })
      try {
        service.close({ stream: kind })
        expect(views.holders(id!)).toBe(0)
      } finally {
        unregisterReplacement()
      }
    } finally {
      lock.unlock()
      if (!settled) await opening.catch(() => {})
    }
  },
)

test("exhausted Models view admission leaves no row, holder, stream, or build", async () => {
  const { builds, path, repository, service, views } = modelContentionFixture({
    admissionDeadlineMs: 100,
  })
  beginContentionLock(path)
  let ticks = 0
  const timer = setInterval(() => ticks++, 5)
  try {
    await expect(openModelView(service, "ordinary")).rejects.toThrow(/database is busy/)
  } finally {
    clearInterval(timer)
  }
  expect(ticks).toBeGreaterThan(0)
  expect(service.size).toBe(0)
  expect(contentionViewID(repository)).toBeUndefined()
  expect(views.holders(1)).toBe(0)
  expect(builds).toHaveLength(0)
})

test("an idle DecisionViews sweep interrupted by an external writer retries on the next open", () => {
  let lock: ReturnType<typeof beginContentionLock> | undefined
  const { path, repository, views } = modelContentionFixture({
    // The route read starts after admission commits, but before the maintenance writes.
    onRoute: () => {
      lock ??= beginContentionLock(path)
    },
  })
  const idleID = repository.atomic(
    (db) => openDecisionView(db, "/idle-project", CONTENTION_REQUEST, 0).id,
  )
  const idleView = () => repository.read((db) => storedView(db, idleID))
  try {
    const id = views.open(CONTENTION_PROJECT, CONTENTION_REQUEST)
    expect(views.lastError).toBeInstanceOf(SQLiteError)
    expect(views.lastError).toMatchObject({ code: "SQLITE_BUSY" })
    expect(idleView()?.id).toBe(idleID)
    lock!.unlock()

    expect(views.open(CONTENTION_PROJECT, CONTENTION_REQUEST)).toBe(id)
    expect(idleView()).toBeUndefined()
    expect(views.holders(id)).toBe(2)
  } finally {
    lock?.unlock()
  }
})

test.each([
  "opener unregistered",
  "opener replaced",
  "operator scope changed",
  "stream closed",
] as const)("pooled admission does not write after %s while waiting", async (reason) => {
  const fixture = modelContentionFixture()
  const lock = beginContentionLock(fixture.path)
  const opening = openModelView(fixture.service, "pooled")
  let unregisterReplacement: (() => void) | undefined
  try {
    expect(await Promise.race([fixture.busyAttempt, opening])).toBeUndefined()
    if (reason === "opener unregistered") fixture.unregister()
    else if (reason === "opener replaced")
      unregisterReplacement = registerDecisionViewOpener(CONTENTION_PROJECT, {
        datastoreID: CONTENTION_DATASTORE,
        open: (request) =>
          fixture.views.open(CONTENTION_PROJECT, StoredDecisionViewRequestSchema.parse(request)),
        release: (id) => fixture.views.release(id),
      })
    else if (reason === "operator scope changed") fixture.changeScope()
    else fixture.service.close({ stream: "pooled" })
    lock.unlock()
    await expect(opening).rejects.toThrow(/unavailable|scope changed|disposed/)
  } finally {
    lock.unlock()
    unregisterReplacement?.()
  }
  expect(fixture.service.size).toBe(0)
  expect(contentionViewID(fixture.repository, [CONTENTION_PROJECT])).toBeUndefined()
  expect(fixture.views.holders(1)).toBe(0)
  expect(fixture.builds).toHaveLength(0)
})

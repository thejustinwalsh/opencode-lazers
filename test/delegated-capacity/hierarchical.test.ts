import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { registerProject } from "../../src/project-key.ts"
import { ensureProjectOverviewSchema } from "../../src/projects/overview-store.ts"
import { acquirePresence } from "../../src/projects/presence.ts"
import { projectsOperations } from "../../src/projects/rpc.ts"
import { DelegatedAgentCapacity } from "../../src/runner/delegated-agent-capacity.ts"
import type { PlanWorkspaceBinding } from "../../src/runner/plan-workspace/binding.ts"
import { physicalWorkspaceKey } from "../../src/runner/plan-workspace/binding.ts"
import { RunnerStore } from "../../src/runner/store.ts"
import { TaskRepository } from "../../src/storage.ts"
import { validProposal } from "../proposal.ts"

type Project = {
  repository: TaskRepository
  store: RunnerStore
  capacity: DelegatedAgentCapacity
  key: string
  projectID: string
}

const fixtures: Array<{ directory: string; repositories: TaskRepository[] }> = []
afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    for (const repository of fixture.repositories) repository.close()
    rmSync(fixture.directory, { recursive: true, force: true })
  }
})

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "lazers-hierarchical-capacity-"))
  const repositories: TaskRepository[] = []
  fixtures.push({ directory, repositories })
  const projects: Project[] = []

  for (const name of ["alpha", "beta"]) {
    const projectDirectory = join(directory, name)
    mkdirSync(projectDirectory)
    const repository = new TaskRepository(join(directory, "tasks.sqlite"), projectDirectory)
    repositories.push(repository)
    const store = new RunnerStore(repository)
    const projectID = `opencode-${name}`
    const key = (
      await registerProject(repository, {
        directory: projectDirectory,
        opencodeProjectID: projectID,
      })
    ).key
    const capacity = new DelegatedAgentCapacity(repository, key)
    await capacity.ready()
    projects.push({ repository, store, capacity, key, projectID })
  }

  const [alpha, beta] = projects as [Project, Project]
  const operations = projectsOperations(alpha.repository, { loaded: () => [] })
  return { directory, alpha, beta, operations }
}

function binding(directory: string): PlanWorkspaceBinding {
  return {
    directory,
    branch: "main",
    sourceHead: "b".repeat(40),
    sourceMode: "home-head",
    creatorSessionID: "architect-session",
  }
}

function candidate(project: Project, directory: string, index: number) {
  const taskID = crypto.randomUUID()
  const proposal = {
    ...validProposal(),
    objective: `Hierarchical capacity candidate ${index}`,
    writeScope: [`src/capacity-${index}.ts`],
  }
  project.repository.insert({
    schemaVersion: 1,
    id: taskID,
    revision: 1,
    status: "submitted",
    createdAt: new Date().toISOString(),
    provenance: {
      projectID: project.projectID,
      projectDirectory: project.repository.projectDirectory,
      workspaceDirectory: directory,
      sessionID: "architect-session",
      startingRevision: { kind: "unborn" },
    },
    proposal,
  })
  const plan = project.store.submit(
    {
      requestID: `hierarchical-${index}-${crypto.randomUUID()}`,
      objective: `Hierarchical capacity plan ${index}`,
      baseCommit: "b".repeat(40),
      nodes: [{ taskID, revision: 1 }],
      dependencies: [],
      integrationOrder: [taskID],
      verification: proposal.verification,
      acceptance: proposal.acceptance,
    },
    "architect-session",
    undefined,
    binding(directory),
  )
  return { planID: plan.planID, taskID }
}

function attempt(
  project: Project,
  queued: { planID: string; taskID: string; attemptNumber: number },
  sessionID = `worker-${crypto.randomUUID()}`,
) {
  const requestID = project.repository.read(
    (db) =>
      db
        .query<{ id: string }, [string, string]>(
          "SELECT id FROM delegated_agent_admissions WHERE plan_id=? AND task_id=? AND state='queued'",
        )
        .get(queued.planID, queued.taskID)?.id,
  )
  if (!requestID) throw new Error("Expected a durable queued admission")
  const attemptID = crypto.randomUUID()
  return project.repository.atomic((db) => {
    if (!project.capacity.admitRunnerInTransaction(db, requestID, attemptID)) return false
    db.query(
      `INSERT INTO runner_attempts
       (id,plan_id,task_id,number,session_id,message_id,workspace,base_commit,policy,state,started_at)
       VALUES(?,?,?,1,?,?,?,?,?,'preparing',?)`,
    ).run(
      attemptID,
      queued.planID,
      queued.taskID,
      sessionID,
      `message-${attemptID}`,
      join(project.repository.projectDirectory, ".worktrees", `ephemeral-${attemptID}`),
      "b".repeat(40),
      "{}",
      Date.now(),
    )
    return { attemptID, sessionID }
  })
}

test("global, project, and stable-root ceilings compose across registered projects", async () => {
  const f = await fixture()
  const rootA = join(f.directory, "home-a")
  const rootA2 = join(f.directory, "home-a2")
  const rootB = join(f.directory, "home-b")
  for (const root of [rootA, rootA2, rootB]) mkdirSync(root)

  expect(f.operations.setCapacitySetting({ kind: "global" }, "globalSlots", 3)).toEqual({
    ok: true,
  })
  expect(f.operations.setCapacitySetting({ kind: "global" }, "rootSlots", 1)).toEqual({
    ok: true,
  })
  expect(
    f.operations.setCapacitySetting({ kind: "project", key: f.alpha.key }, "limit", 4),
  ).toEqual({ ok: true })
  expect(f.operations.setRootCapacity(f.alpha.key, rootA, 2)).toEqual({ ok: true })

  const a1 = candidate(f.alpha, rootA, 1)
  const a2 = candidate(f.alpha, rootA, 2)
  const a3 = candidate(f.alpha, rootA2, 3)
  const b1 = candidate(f.beta, rootB, 4)
  await Promise.all([
    f.alpha.capacity.ensureRunnerQueued({ ...a1, attemptNumber: 1 }),
    f.alpha.capacity.ensureRunnerQueued({ ...a2, attemptNumber: 1 }),
    f.alpha.capacity.ensureRunnerQueued({ ...a3, attemptNumber: 1 }),
    f.beta.capacity.ensureRunnerQueued({ ...b1, attemptNumber: 1 }),
  ])
  const first = attempt(f.alpha, { ...a1, attemptNumber: 1 })
  const second = attempt(f.alpha, { ...a2, attemptNumber: 1 })
  const inheritedRoot = attempt(f.alpha, { ...a3, attemptNumber: 1 })
  expect(typeof (first as { sessionID: string }).sessionID).toBe("string")
  expect(typeof (second as { sessionID: string }).sessionID).toBe("string")
  expect(typeof (inheritedRoot as { sessionID: string }).sessionID).toBe("string")
  expect(attempt(f.beta, { ...b1, attemptNumber: 1 })).toBe(false)
  await expect(f.alpha.capacity.settings()).resolves.toMatchObject({ active: 3 })
  expect(
    f.operations.capacityStatus({
      kind: "root",
      projectKey: f.alpha.key,
      rootKey: rootA,
    }),
  ).toMatchObject({
    ok: true,
    status: {
      active: 2,
      configuredLimit: 2,
      effectiveLimit: 2,
      configuredSource: "root-override",
    },
  })
  expect(
    f.operations.capacityStatus({
      kind: "root",
      projectKey: f.alpha.key,
      rootKey: rootA2,
    }),
  ).toMatchObject({
    ok: true,
    status: {
      active: 1,
      configuredLimit: 1,
      configuredSource: "root-default",
      inheritedFrom: "global.rootSlots",
    },
  })
  expect(f.operations.capacityStatus({ kind: "global" })).toMatchObject({
    ok: true,
    status: { active: 3, configuredLimit: 3, remaining: 0 },
  })

  await f.alpha.capacity.releaseRunnerSlot(
    (first as { attemptID: string }).attemptID,
    (first as { sessionID: string }).sessionID,
  )
  expect(attempt(f.beta, { ...b1, attemptNumber: 1 })).toMatchObject({
    sessionID: expect.any(String),
  })
})

test("a saturated root queue head does not block an eligible different root", async () => {
  const f = await fixture()
  const rootA = join(f.directory, "same-root")
  const rootB = join(f.directory, "other-root")
  mkdirSync(rootA)
  mkdirSync(rootB)
  f.operations.setCapacitySetting({ kind: "global" }, "globalSlots", 3)
  f.operations.setCapacitySetting({ kind: "global" }, "rootSlots", 1)

  const active = candidate(f.alpha, rootA, 10)
  const blocked = candidate(f.alpha, rootA, 11)
  const eligible = candidate(f.alpha, rootB, 12)
  await f.alpha.capacity.ensureRunnerQueued({ ...active, attemptNumber: 1 })
  const blockedID = await f.alpha.capacity.ensureRunnerQueued({
    ...blocked,
    attemptNumber: 1,
  })
  const eligibleID = await f.alpha.capacity.ensureRunnerQueued({
    ...eligible,
    attemptNumber: 1,
  })
  expect(attempt(f.alpha, { ...active, attemptNumber: 1 })).toMatchObject({
    sessionID: expect.any(String),
  })
  expect(attempt(f.alpha, { ...blocked, attemptNumber: 1 })).toBe(false)
  expect(attempt(f.alpha, { ...eligible, attemptNumber: 1 })).toMatchObject({
    sessionID: expect.any(String),
  })
  expect(
    f.alpha.repository.read(
      (db) =>
        db
          .query<{ state: string }, [string]>(
            "SELECT state FROM delegated_agent_admissions WHERE id=?",
          )
          .get(blockedID)?.state,
    ),
  ).toBe("queued")
  expect(
    f.alpha.repository.read(
      (db) =>
        db
          .query<{ state: string }, [string]>(
            "SELECT state FROM delegated_agent_admissions WHERE id=?",
          )
          .get(eligibleID)?.state,
    ),
  ).toBe("admitted")
})

test("scheduler-owned helpers inherit their runner root and wake when that slot is released", async () => {
  const f = await fixture()
  const root = join(f.directory, "bound-plan-home")
  mkdirSync(root)
  f.operations.setCapacitySetting({ kind: "global" }, "globalSlots", 2)
  f.operations.setCapacitySetting({ kind: "global" }, "rootSlots", 1)
  const task = candidate(f.alpha, root, 20)
  await f.alpha.capacity.ensureRunnerQueued({ ...task, attemptNumber: 1 })
  const runner = attempt(f.alpha, { ...task, attemptNumber: 1 })
  expect(typeof (runner as { sessionID: string }).sessionID).toBe("string")

  const child = await f.alpha.capacity.ensureNativeQueued({
    parentSessionID: (runner as { sessionID: string }).sessionID,
    toolCallID: "helper-call",
    agent: "research",
    description: "root-bound helper",
  })
  const childRoot = f.alpha.repository.read(
    (db) =>
      db
        .query<{ root_key: string | null }, [string]>(
          "SELECT root_key FROM delegated_agent_admissions WHERE id=?",
        )
        .get(child)?.root_key,
  )
  expect(childRoot).toBe(physicalWorkspaceKey(root))

  const waiting = f.alpha.capacity.waitForNative(child, AbortSignal.timeout(2_000))
  expect(
    await f.alpha.capacity.releaseRunnerSlot(
      (runner as { attemptID: string }).attemptID,
      (runner as { sessionID: string }).sessionID,
    ),
  ).toBe(true)
  await waiting
  expect(
    f.alpha.repository.read(
      (db) =>
        db
          .query<{ state: string }, [string]>(
            "SELECT state FROM delegated_agent_admissions WHERE id=?",
          )
          .get(child)?.state,
    ),
  ).toBe("admitted")
})

test("concurrent project runtimes reserve the single global slot only once", async () => {
  const f = await fixture()
  const rootA = join(f.directory, "race-home-a")
  const rootB = join(f.directory, "race-home-b")
  mkdirSync(rootA)
  mkdirSync(rootB)
  f.operations.setCapacitySetting({ kind: "global" }, "globalSlots", 1)
  const a = candidate(f.alpha, rootA, 30)
  const b = candidate(f.beta, rootB, 31)
  await Promise.all([
    f.alpha.capacity.ensureRunnerQueued({ ...a, attemptNumber: 1 }),
    f.beta.capacity.ensureRunnerQueued({ ...b, attemptNumber: 1 }),
  ])
  const results = await Promise.all([
    Promise.resolve().then(() => attempt(f.alpha, { ...a, attemptNumber: 1 })),
    Promise.resolve().then(() => attempt(f.beta, { ...b, attemptNumber: 1 })),
  ])
  expect(results.filter(Boolean)).toHaveLength(1)
  expect(f.operations.capacityStatus({ kind: "global" })).toMatchObject({
    ok: true,
    status: { active: 1, configuredLimit: 1 },
  })
})

test("restart reconciliation releases dead queued owners but retains bound executions", async () => {
  const f = await fixture()
  const orphan = await f.alpha.capacity.ensureNativeQueued({
    parentSessionID: "orphan-parent",
    toolCallID: "orphan-call",
    agent: "research",
    description: "never bound",
  })
  f.alpha.repository.atomic((db) =>
    db
      .query("UPDATE delegated_agent_admissions SET process_id=? WHERE id=?")
      .run(process.pid + 1_000_000, orphan),
  )
  expect(await f.alpha.capacity.settings()).toMatchObject({ active: 0 })
  expect(
    f.alpha.repository.read(
      (db) =>
        db
          .query<{ state: string }, [string]>(
            "SELECT state FROM delegated_agent_admissions WHERE id=?",
          )
          .get(orphan)?.state,
    ),
  ).toBe("cancelled")

  const bound = await f.alpha.capacity.ensureNativeQueued({
    parentSessionID: "bound-parent",
    toolCallID: "bound-call",
    agent: "research",
    description: "still alive",
  })
  await f.alpha.capacity.waitForNative(bound, AbortSignal.timeout(2_000))
  expect(await f.alpha.capacity.bindNativeChild(bound, "child-session")).toBe(true)
  f.alpha.repository.atomic((db) =>
    db
      .query("UPDATE delegated_agent_admissions SET process_id=? WHERE id=?")
      .run(process.pid + 1_000_000, bound),
  )
  expect(await f.alpha.capacity.settings()).toMatchObject({ active: 1 })
  expect(
    f.alpha.repository.read(
      (db) =>
        db
          .query<{ state: string }, [string]>(
            "SELECT state FROM delegated_agent_admissions WHERE id=?",
          )
          .get(bound)?.state,
    ),
  ).toBe("admitted")
})

test("an unadmitted queue head competes only for the limited scopes it shares", async () => {
  const f = await fixture()
  const rootA = join(f.directory, "compete-home-a")
  const rootB = join(f.directory, "compete-home-b")
  mkdirSync(rootA)
  mkdirSync(rootB)
  f.operations.setCapacitySetting({ kind: "project", key: f.alpha.key }, "limit", 2)
  const head = candidate(f.alpha, rootA, 40)
  const unrelated = candidate(f.beta, rootB, 41)
  await f.alpha.capacity.ensureRunnerQueued({ ...head, attemptNumber: 1 })
  await f.beta.capacity.ensureRunnerQueued({ ...unrelated, attemptNumber: 1 })
  // Without a global ceiling the other project's limit is not shared: beta does not wait.
  expect(attempt(f.beta, { ...unrelated, attemptNumber: 1 })).toMatchObject({
    sessionID: expect.any(String),
  })

  // A shared global ceiling keeps the shared priority order: a loaded project's older eligible
  // head goes first.
  f.operations.setCapacitySetting({ kind: "global" }, "globalSlots", 3)
  ensureProjectOverviewSchema(f.alpha.repository)
  const alphaLoaded = acquirePresence(f.alpha.repository, f.alpha.repository.projectDirectory)
  const later = candidate(f.beta, rootB, 42)
  await f.beta.capacity.ensureRunnerQueued({ ...later, attemptNumber: 1 })
  expect(attempt(f.beta, { ...later, attemptNumber: 1 })).toBe(false)
  alphaLoaded.release()
  expect(attempt(f.alpha, { ...head, attemptNumber: 1 })).toMatchObject({
    sessionID: expect.any(String),
  })
  expect(attempt(f.beta, { ...later, attemptNumber: 1 })).toMatchObject({
    sessionID: expect.any(String),
  })
})

test("with a global ceiling, an unloaded project's queued head does not block loaded projects", async () => {
  const f = await fixture()
  const rootA = join(f.directory, "unloaded-home-a")
  const rootB = join(f.directory, "unloaded-home-b")
  mkdirSync(rootA)
  mkdirSync(rootB)
  f.operations.setCapacitySetting({ kind: "global" }, "globalSlots", 2)
  ensureProjectOverviewSchema(f.alpha.repository)
  const betaLoaded = acquirePresence(f.beta.repository, f.beta.repository.projectDirectory)
  try {
    // Alpha queued work, then its runtime went away: nothing will dispatch its head.
    const stranded = candidate(f.alpha, rootA, 50)
    const strandedID = await f.alpha.capacity.ensureRunnerQueued({ ...stranded, attemptNumber: 1 })
    const eligible = candidate(f.beta, rootB, 51)
    await f.beta.capacity.ensureRunnerQueued({ ...eligible, attemptNumber: 1 })
    expect(attempt(f.beta, { ...eligible, attemptNumber: 1 })).toMatchObject({
      sessionID: expect.any(String),
    })
    // The stranded head keeps its place: when alpha loads again it is still next.
    expect(
      f.alpha.repository.read(
        (db) =>
          db
            .query<{ state: string }, [string]>(
              "SELECT state FROM delegated_agent_admissions WHERE id=?",
            )
            .get(strandedID)?.state,
      ),
    ).toBe("queued")
    expect(attempt(f.alpha, { ...stranded, attemptNumber: 1 })).toMatchObject({
      sessionID: expect.any(String),
    })
  } finally {
    betaLoaded.release()
  }
})

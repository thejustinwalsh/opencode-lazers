import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { Session } from "@opencode/schema/session"
import { ProjectIndex } from "../../src/context/index.ts"
import { scanPackageUsage } from "../../src/gambits/inventory.ts"
import type { GambitHost, GambitSessionObservation } from "../../src/gambits/host.ts"
import { GAMBIT_BUILDER_PERMISSIONS, registerGambitBuilder } from "../../src/gambits/register.ts"
import { registerGambits } from "../../src/gambits/rpc.ts"
import { GambitService } from "../../src/gambits/service.ts"
import { TaskRepository } from "../../src/storage.ts"
import { DelegatedAgentCapacity } from "../../src/runner/delegated-agent-capacity.ts"
import { RunnerStore } from "../../src/runner/store.ts"
import { registerProject } from "../../src/project-key.ts"
import { writeProjectAgentSupplement } from "../../src/projects/agent-instructions/store.ts"
import { registerProjectAgentInstructionDelivery } from "../../src/projects/agent-instructions/delivery.ts"
import { ModelMappingStore } from "../../src/models/mapping-store.ts"
import { assignmentSettingsOf } from "../../src/models/assignment-settings.ts"
import { setProjectSetting } from "../../src/projects/settings.ts"
import { parseBuilderResult } from "../../src/gambits/candidate.ts"
import { readRoleCompletion } from "../../src/runner/role-completion.ts"

const roots: string[] = []
const repositories: TaskRepository[] = []
const indexes: ProjectIndex[] = []
const PROJECT_ID = "opencode-project"
const PROJECT_KEY = "github.com/example/gambits"
const PARENT_SESSION_ID = "ses_parent"
const ROUTE = { providerID: "anthropic", id: "claude-sonnet", variant: "high" }
const NOW = 1_800_000_000_000

afterEach(() => {
  for (const index of indexes.splice(0)) index.close()
  for (const repository of repositories.splice(0)) repository.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function git(root: string, ...args: string[]) {
  const process = Bun.spawn(["git", "-C", root, ...args], {
    stdout: "ignore",
    stderr: "pipe",
  })
  const [code, error] = await Promise.all([process.exited, new Response(process.stderr).text()])
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${error}`)
}

function projectFixture() {
  const root = mkdtempSync(join(tmpdir(), "lazers-gambits-"))
  roots.push(root)
  const projectDirectory = join(root, "project")
  mkdirSync(join(projectDirectory, "packages", "app", "src"), { recursive: true })
  mkdirSync(join(projectDirectory, "packages", "core"), { recursive: true })
  writeFileSync(
    join(projectDirectory, "package.json"),
    JSON.stringify({ name: "fixture", workspaces: ["packages/*"] }),
  )
  writeFileSync(
    join(projectDirectory, "packages", "app", "package.json"),
    JSON.stringify({
      name: "app",
      version: "0.4.0",
      dependencies: { "@acme/core": "workspace:*", "solid-js": "^1.9.0" },
    }),
  )
  writeFileSync(
    join(projectDirectory, "packages", "core", "package.json"),
    JSON.stringify({ name: "@acme/core", version: "1.2.3" }),
  )
  writeFileSync(
    join(projectDirectory, "bun.lock"),
    JSON.stringify({
      lockfileVersion: 2,
      workspaces: {
        "": { name: "fixture" },
        "packages/app": {
          name: "app",
          dependencies: { "@acme/core": "workspace:*", "solid-js": "^1.9.0" },
        },
        "packages/core": { name: "@acme/core" },
      },
      packages: { "solid-js": ["solid-js@1.9.18", "", {}] },
    }),
  )
  const source = 'import { createSignal } from "solid-js"\nimport { version } from "@acme/core"\n'
  writeFileSync(join(projectDirectory, "packages", "app", "src", "main.js"), source)
  return { root, projectDirectory, source }
}

async function indexFiles(root: string) {
  await git(root, "init", "--quiet")
  await git(root, "add", "-A")
}

function inventoryReader(root: string) {
  return async (path: string) => {
    const content = await Bun.file(join(root, path))
      .text()
      .catch(() => undefined)
    return content === undefined ? undefined : { content, hash: Bun.hash(content).toString() }
  }
}

test("a denied workspace manifest cannot lend child imports to the root's resolved version", async () => {
  const { projectDirectory } = projectFixture()
  writeFileSync(
    join(projectDirectory, "package.json"),
    JSON.stringify({
      name: "fixture",
      workspaces: ["packages/*"],
      dependencies: { "solid-js": "1.9.18" },
    }),
  )
  writeFileSync(
    join(projectDirectory, "bun.lock"),
    JSON.stringify({
      lockfileVersion: 2,
      workspaces: { "": { name: "fixture", dependencies: { "solid-js": "1.9.18" } } },
      packages: { "solid-js": ["solid-js@1.9.18", "", {}] },
    }),
  )
  await indexFiles(projectDirectory)
  const read = inventoryReader(projectDirectory)
  const inventory = await scanPackageUsage({
    root: projectDirectory,
    source: { include: ["packages/app/**/*.js"], exclude: [] },
    read: (path) =>
      path === "packages/app/package.json" ? Promise.resolve(undefined) : read(path),
  })
  expect(inventory.packages.filter((pkg) => pkg.name === "solid-js")).toMatchObject([
    { workspace: "packages/app", version: null, versionStatus: "unsupported" },
  ])
})

test("inventory resolves workspace and lockfile versions from actual JavaScript imports", async () => {
  const { projectDirectory, source } = projectFixture()
  writeFileSync(
    join(projectDirectory, "packages", "app", "src", "main.js"),
    `${source}import { Database } from "bun:sqlite"\nconst lazy = import("runtime-only")\nconst dynamic = import(packageName)\nconst cjs = require("optional-package")\n`,
  )
  await indexFiles(projectDirectory)
  const inventory = await scanPackageUsage({
    root: projectDirectory,
    source: { include: ["packages/app/**/*.js"], exclude: [] },
    sourceOrigin: "profile",
    read: inventoryReader(projectDirectory),
  })

  expect(inventory.sourceIdentity).toBe("unavailable")
  expect(inventory.sourceOrigin).toBe("profile")
  expect(inventory.workspaces).toEqual([
    { path: "", name: "fixture", version: null },
    { path: "packages/app", name: "app", version: "0.4.0" },
    { path: "packages/core", name: "@acme/core", version: "1.2.3" },
  ])
  expect(inventory.packages).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: "solid-js",
        version: "1.9.18",
        versionStatus: "resolved",
        workspace: "packages/app",
        apis: ["createSignal"],
      }),
      expect.objectContaining({
        name: "@acme/core",
        version: "1.2.3",
        versionStatus: "resolved",
        workspace: "packages/app",
        apis: ["version"],
      }),
    ]),
  )
  expect(inventory.representativeSources).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: "packages/app/src/main.js",
        packageName: "solid-js",
        sourceClass: "product",
      }),
    ]),
  )
  expect(inventory.packages).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: "runtime-only",
        versionStatus: "undeclared",
        unsupported: [
          "import is not declared by workspace packages/app",
          "literal dynamic import; runtime condition is not resolved",
        ],
      }),
      expect.objectContaining({
        name: "optional-package",
        versionStatus: "undeclared",
        unsupported: [
          "CommonJS require import",
          "import is not declared by workspace packages/app",
        ],
      }),
    ]),
  )
  expect(inventory.coverage.dynamicImports).toBe(3)
  expect(inventory.unsupported).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ reason: "non-literal dynamic import" }),
      expect.objectContaining({
        reason: "bun:sqlite: Runtime built-in module has no lockfile package version",
      }),
    ]),
  )
})

test("derived inventory discovers nested JavaScript and lock metadata without Git", async () => {
  const { projectDirectory } = projectFixture()
  const inventory = await scanPackageUsage({
    root: projectDirectory,
    read: inventoryReader(projectDirectory),
  })
  expect(inventory.sourceOrigin).toBe("derived")
  expect(inventory.sourceIdentity).toBe("unavailable")
  expect(inventory.packages).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: "solid-js",
        version: "1.9.18",
        versionStatus: "resolved",
      }),
    ]),
  )
  expect(inventory.coverage).toMatchObject({ manifests: 3, lockfiles: 1, scannedFiles: 1 })
})

test("npm workspace resolution uses the importing workspace's installed version", async () => {
  const { projectDirectory } = projectFixture()
  const appManifestPath = join(projectDirectory, "packages", "app", "package.json")
  writeFileSync(
    appManifestPath,
    JSON.stringify({
      name: "app",
      version: "0.4.0",
      dependencies: { "solid-js": "^1.9.0" },
    }),
  )
  writeFileSync(
    join(projectDirectory, "package.json"),
    JSON.stringify({
      name: "fixture",
      packageManager: "npm@10.9.0",
      workspaces: ["packages/*"],
    }),
  )
  rmSync(join(projectDirectory, "bun.lock"))
  writeFileSync(
    join(projectDirectory, "package-lock.json"),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { name: "fixture", workspaces: ["packages/*"] },
        "packages/app": { name: "app", dependencies: { "solid-js": "^1.9.0" } },
        "packages/core": { name: "@acme/core", version: "1.2.3" },
        "packages/app/node_modules/solid-js": { version: "1.9.17" },
        "node_modules/solid-js": { version: "1.9.18" },
      },
    }),
  )
  await indexFiles(projectDirectory)
  const inventory = await scanPackageUsage({
    root: projectDirectory,
    source: { include: ["packages/app/**/*.js"], exclude: [] },
    read: inventoryReader(projectDirectory),
  })
  expect(inventory.packages).toContainEqual(
    expect.objectContaining({
      name: "solid-js",
      version: "1.9.17",
      versionStatus: "resolved",
    }),
  )
  writeFileSync(
    appManifestPath,
    JSON.stringify({
      name: "app",
      version: "0.4.0",
      dependencies: { "solid-js": "^1.8.0" },
    }),
  )
  const changedManifest = await scanPackageUsage({
    root: projectDirectory,
    source: { include: ["packages/app/**/*.js"], exclude: [] },
    read: inventoryReader(projectDirectory),
  })
  expect(changedManifest.manifestHash).not.toBe(inventory.manifestHash)
  expect(changedManifest.sourceHash).toBe(inventory.sourceHash)
})

test("ProjectIndex enforces native permission and bounded reads for inventory inputs", async () => {
  const root = mkdtempSync(join(tmpdir(), "lazers-gambit-index-"))
  roots.push(root)
  writeFileSync(join(root, "package.json"), '{"name":"bounded"}')
  const repository = new TaskRepository(join(root, "tasks.sqlite"), root)
  repositories.push(repository)
  let allowed = false
  const index = new ProjectIndex(root, join(root, "context"), repository, async () => allowed)
  indexes.push(index)

  expect(
    await index.readPackageFile(
      { sessionID: PARENT_SESSION_ID, agent: "architect" },
      "package.json",
      100,
    ),
  ).toBeUndefined()
  allowed = true
  expect(
    await index.readPackageFile(
      { sessionID: PARENT_SESSION_ID, agent: "architect" },
      "package.json",
      4,
    ),
  ).toBeUndefined()
  expect(
    await index.readPackageFile(
      { sessionID: PARENT_SESSION_ID, agent: "architect" },
      "package.json",
      100,
    ),
  ).toBe('{"name":"bounded"}')
})

test("inventory respects source exclusions even for tests", async () => {
  const { projectDirectory } = projectFixture()
  writeFileSync(
    join(projectDirectory, "packages/app/src/main.test.js"),
    'import { onMount } from "solid-js"',
  )
  await indexFiles(projectDirectory)
  const inventory = await scanPackageUsage({
    root: projectDirectory,
    source: { include: ["packages/app/**/*.js"], exclude: ["**/*.test.js"] },
    sourceOrigin: "profile",
    read: inventoryReader(projectDirectory),
  })
  expect(inventory.packages.find((entry) => entry.name === "solid-js")?.apis).toEqual([
    "createSignal",
  ])
  expect(inventory.coverage.testsScanned).toBe(0)
})

type ChildState = Extract<GambitSessionObservation, { found: true }>

function hostFixture(
  projectDirectory: string,
  options: { autoFinish?: boolean; outcome?: "succeeded" | "failed" } = {},
) {
  let parentLive = true
  let child: ChildState | undefined
  let promptText = ""
  let promptID = ""
  const reply = JSON.stringify({
    selections: [
      {
        packageName: "solid-js",
        packageVersion: "1.9.18",
        reason: "The app imports a reactive API.",
      },
    ],
    candidates: [
      {
        gambitID: "solid-signal-cleanup",
        packageName: "solid-js",
        packageVersion: "1.9.18",
        apis: ["createSignal"],
        paths: ["packages/app/src/main.ts"],
        situation: "When a signal is created inside a short-lived owner.",
        pitfall: "An unowned root can outlive its view.",
        action: "Use a scoped owner for reactive work.",
        example: "",
        sources: [
          {
            url: "https://docs.solidjs.com/concepts/signals",
            title: "Signals",
            retrievedAt: "2026-11-30T00:00:00Z",
            appliesTo: "solid-js@1.9.18",
          },
        ],
      },
    ],
  })
  const parent: ChildState = {
    found: true,
    id: PARENT_SESSION_ID,
    projectID: PROJECT_ID,
    agent: "architect",
    directory: projectDirectory,
    archived: false,
    updatedAt: NOW,
  }
  const host: GambitHost = {
    validateParent: async (sessionID, projectID) =>
      parentLive &&
      (sessionID === "parent" || sessionID === PARENT_SESSION_ID) &&
      projectID === PROJECT_ID,
    create: async ({ id, directory, projectID, runID }) => {
      if (child?.id === id) return "exists"
      promptID = ""
      child = {
        found: true,
        id,
        runID,
        projectID,
        agent: "gambit-builder",
        directory,
        archived: false,
        updatedAt: NOW,
      }
      return "created"
    },
    hasPrompt: async (sessionID, messageID) => sessionID === child?.id && messageID === promptID,
    prompt: async ({ sessionID, messageID, text }) => {
      promptText = text
      if (!child || child.id !== sessionID) throw new Error("unexpected child prompt")
      promptID = messageID
      child = {
        ...child,
        inputState: options.autoFinish ? "settled" : "active",
        busyAt: NOW + 1,
        ...(options.autoFinish ? { idleAt: NOW + 2, outcome: options.outcome ?? "succeeded" } : {}),
      }
    },
    observe: async (sessionID) => {
      if (sessionID === "parent" || sessionID === PARENT_SESSION_ID)
        return parentLive ? parent : { found: false }
      return child?.id === sessionID ? child : { found: false }
    },
    reply: async () => ({
      text: reply.replaceAll("packages/app/src/main.ts", "packages/app/src/main.js"),
      inputTokens: 120,
      outputTokens: 80,
      cacheReadTokens: 0,
    }),
    stop: async () => {
      if (child)
        child = {
          ...child,
          inputState: promptID ? "settled" : "missing",
          idleAt: NOW + 2,
          outcome: "interrupted",
        }
      return true
    },
  }
  return {
    host,
    promptText: () => promptText,
    child: () => child,
    setParentLive(value: boolean) {
      parentLive = value
    },
    finish(outcome: "succeeded" | "failed" = "succeeded") {
      if (child) child = { ...child, inputState: "settled", idleAt: NOW + 2, outcome }
    },
  }
}

async function serviceFixture(
  options: {
    autoFinish?: boolean
    outcome?: "succeeded" | "failed"
    route?: typeof ROUTE | null
    parentStopsAfterAdmission?: boolean
    completionFailureLimit?: number
  } = {},
) {
  const project = projectFixture()
  await indexFiles(project.projectDirectory)
  const repository = new TaskRepository(
    join(project.root, "tasks.sqlite"),
    project.projectDirectory,
  )
  repositories.push(repository)
  new RunnerStore(repository)
  const capacity = new DelegatedAgentCapacity(repository, PROJECT_KEY)
  const host = hostFixture(project.projectDirectory, options)
  if (options.parentStopsAfterAdmission) {
    const tryAdmitNative = capacity.tryAdmitNative.bind(capacity)
    capacity.tryAdmitNative = async (requestID) => {
      const result = await tryAdmitNative(requestID)
      if (result === "admitted") host.setParentLive(false)
      return result
    }
  }
  const index = new ProjectIndex(
    project.projectDirectory,
    join(project.root, "context"),
    repository,
    async () => true,
  )
  indexes.push(index)
  const deps = {
    repository,
    capacity,
    host: host.host,
    projectID: PROJECT_ID,
    projectKey: Promise.resolve(PROJECT_KEY),
    projectDirectory: project.projectDirectory,
    indexFor: () => index,
    configuredRoute: async () => (options.route === undefined ? ROUTE : options.route),
    wake: () => undefined,
    now: () => NOW,
    completionFailureLimit: options.completionFailureLimit,
  }
  return {
    ...project,
    repository,
    capacity,
    host,
    service: new GambitService(deps),
    newService: () => new GambitService(deps),
  }
}

test("initialization is explicit, dispatches through native capacity, and stores immutable provenance", async () => {
  const fixture = await serviceFixture({ autoFinish: true })
  await fixture.service.tick()
  expect(fixture.service.store.latestRun(PROJECT_KEY)).toBeUndefined()
  expect(fixture.host.child()).toBeUndefined()

  const initialized = await fixture.service.initialize({ sessionID: "parent" })
  expect(initialized.ok).toBe(true)
  expect(fixture.service.store.settings(PROJECT_KEY)).toMatchObject({
    initializedAt: NOW,
    reviewInterval: "weekly",
    nextDueAt: NOW + 7 * 24 * 60 * 60 * 1000,
  })
  expect(fixture.service.store.latestRun(PROJECT_KEY)?.route).toEqual(ROUTE)
  expect(fixture.host.child()).toBeUndefined()

  await fixture.service.tick()
  expect(fixture.host.promptText()).toContain("Observed package inventory")
  expect(fixture.host.child()).toMatchObject({
    agent: "gambit-builder",
    projectID: PROJECT_ID,
  })
  const admitted = fixture.repository.read((db) =>
    db
      .query<{ state: string; agent: string }, []>(
        "SELECT state,agent FROM delegated_agent_admissions WHERE kind='native'",
      )
      .get(),
  )
  expect(admitted).toEqual({ state: "admitted", agent: "gambit-builder" })

  await fixture.service.tick()
  const completed = fixture.service.store.latestRun(PROJECT_KEY)!
  expect(completed.state).toBe("completed")
  expect(completed.route).toEqual(ROUTE)
  expect(completed.inputTokens).toBe(120)
  expect(fixture.service.store.candidates(PROJECT_KEY)).toHaveLength(1)
  const candidate = fixture.service.store.candidates(PROJECT_KEY)[0]!
  expect(candidate.payload).toMatchObject({
    applicability: { packageName: "solid-js", packageVersion: "1.9.18" },
    provenance: {
      local: {
        inventoryHash: fixture.service.store.inventory(completed.inventoryID)?.inventoryHash,
      },
      research: { status: "linked", sources: [{ appliesTo: "solid-js@1.9.18" }] },
    },
  })
  expect(candidate.payload).not.toHaveProperty("score")
  expect(
    fixture.service.store.addCandidate({
      projectKey: PROJECT_KEY,
      gambitID: candidate.gambitID,
      runID: candidate.runID,
      packageName: candidate.packageName,
      packageVersion: candidate.packageVersion,
      payload: { shouldNotReplace: true },
    }).id,
  ).toBe(candidate.id)
  expect(fixture.service.store.runCandidateCount(completed.id)).toBe(1)
  expect(() =>
    fixture.repository.atomic((db) =>
      db.query("UPDATE gambit_candidates SET payload_json='{}' WHERE id=?").run(candidate.id),
    ),
  ).toThrow("Gambit revision facts are immutable")
  expect(() =>
    fixture.repository.atomic((db) =>
      db.query("DELETE FROM gambit_candidates WHERE id=?").run(candidate.id),
    ),
  ).toThrow("Gambit revision facts are immutable")
  expect(
    fixture.repository.read((db) =>
      db
        .query<{ state: string }, []>(
          "SELECT state FROM delegated_agent_admissions WHERE kind='native'",
        )
        .get(),
    )?.state,
  ).toBe("released")

  const review = await fixture.service.reviewNow({ sessionID: "parent" })
  expect(review.ok).toBe(true)
  expect(fixture.service.store.latestRun(PROJECT_KEY)).toMatchObject({
    purpose: "review",
    state: "queued",
  })
  expect(
    (await fixture.service.setReviewInterval({ sessionID: "parent", interval: "off" })).ok,
  ).toBe(true)
  expect(fixture.service.store.latestRun(PROJECT_KEY)?.state).toBe("cancelled")
  expect((await fixture.service.read()).reviewInterval).toBe("off")
})

test("Gambit Builder completion binds the native input and survives the packet reminder", async () => {
  const fixture = await serviceFixture({ completionFailureLimit: 5 })
  const initialized = await fixture.service.initialize({ sessionID: "parent" })
  expect(initialized.ok).toBe(true)
  await fixture.service.tick()
  const run = fixture.service.store.latestRun(PROJECT_KEY)!
  const child = fixture.host.child()!
  const nativeReply = await fixture.host.host.reply(child.id)
  const work = JSON.parse(nativeReply!.text) as unknown

  await expect(
    fixture.service.submitCompletion({
      key: {
        operationID: run.id,
        inputID: run.messageID,
        assistantID: "assistant-1",
        callID: "call-1",
      },
      sessionID: "wrong-session",
      submission: { work },
      judge: async () => ({ accepted: true, score: 1 }),
    }),
  ).rejects.toThrow("outside its assigned role")

  const workReply = await fixture.service.submitCompletion({
    key: {
      operationID: run.id,
      inputID: run.messageID,
      assistantID: "assistant-1",
      callID: "call-1",
    },
    sessionID: child.id,
    submission: { work },
    judge: async () => ({ accepted: true, score: 1 }),
  })
  expect(workReply).toMatchObject({ status: "need-self-eval-packet" })

  fixture.host.finish()
  await fixture.service.dispose()
  const restarted = fixture.newService()
  await restarted.tick()
  const rebound = restarted.store.run(run.id)!
  expect(rebound.messageID).not.toBe(run.messageID)

  const packetReply = await restarted.submitCompletion({
    key: {
      operationID: run.id,
      inputID: rebound.messageID,
      assistantID: "assistant-2",
      callID: "call-2",
    },
    sessionID: child.id,
    submission: {
      selfEvaluation: {
        worked: "Researched the observed package and submitted one candidate.",
        wentWrong: "Nothing went wrong.",
        struggled: "No obstacle.",
        recommendations: "Keep the candidate tied to the observed import.",
      },
    },
    judge: async () => ({ accepted: true, score: 1 }),
  })
  expect(packetReply).toMatchObject({ status: "passed" })

  fixture.host.finish()
  await restarted.tick()
  expect(restarted.store.run(run.id)?.state).toBe("completed")
  expect(restarted.store.runCandidateCount(run.id)).toBe(1)
})

test("Gambit Builder stops after one omitted-tool reminder without spending Jev failures", async () => {
  const fixture = await serviceFixture({ completionFailureLimit: 5 })
  const initialized = await fixture.service.initialize({ sessionID: "parent" })
  expect(initialized.ok).toBe(true)
  await fixture.service.tick()
  const first = fixture.service.store.latestRun(PROJECT_KEY)!

  // The first settled turn gets exactly one durable continuation.
  fixture.host.finish()
  await fixture.service.tick()
  const reminder = fixture.service.store.run(first.id)!
  expect(reminder.messageID).not.toBe(first.messageID)
  expect(fixture.repository.read((db) => readRoleCompletion(db, first.id))).toMatchObject({
    inputID: reminder.messageID,
    reminderCount: 1,
    failureCount: 0,
    routeState: "awaiting_work",
  })

  // A second settled turn fails the owning run and does not create another input.
  fixture.host.finish()
  await fixture.service.tick()
  const stopped = fixture.service.store.run(first.id)!
  expect(stopped.state).toBe("failed")
  expect(stopped.error).toContain("after one reminder")
  expect(stopped.messageID).toBe(reminder.messageID)
  expect(fixture.repository.read((db) => readRoleCompletion(db, first.id))).toMatchObject({
    reminderCount: 1,
    failureCount: 0,
    routeState: "awaiting_work",
  })
})

test("missing Builder route and no live parent do not dispatch or invent a fallback", async () => {
  const noRoute = await serviceFixture({ route: null })
  const result = await noRoute.service.initialize({ sessionID: "parent" })
  expect(result).toMatchObject({
    ok: false,
    message: expect.stringContaining("No Gambit Builder route"),
  })
  expect(noRoute.service.store.latestInventory(PROJECT_KEY)).toBeDefined()
  expect(noRoute.service.store.latestRun(PROJECT_KEY)).toBeUndefined()
  expect(noRoute.host.child()).toBeUndefined()

  const noParent = await serviceFixture()
  noParent.host.setParentLive(false)
  expect(await noParent.service.initialize({ sessionID: "parent" })).toMatchObject({ ok: false })
  expect(noParent.service.store.latestInventory(PROJECT_KEY)).toBeUndefined()
  expect(noParent.service.store.latestRun(PROJECT_KEY)).toBeUndefined()
})

test("parent loss after capacity admission releases the slot and settles as a deferral", async () => {
  const fixture = await serviceFixture({ parentStopsAfterAdmission: true })
  expect((await fixture.service.initialize({ sessionID: "parent" })).ok).toBe(true)

  await fixture.service.tick()

  expect(fixture.service.store.latestRun(PROJECT_KEY)).toMatchObject({
    state: "deferred-no-parent",
    error: expect.stringContaining("parent Architect session stopped"),
  })
  expect(fixture.service.store.openRun(PROJECT_KEY)).toBeUndefined()
  expect(fixture.host.child()).toBeUndefined()
  expect(
    fixture.repository.read(
      (db) =>
        db
          .query<{ count: number }, []>(
            "SELECT COUNT(*) AS count FROM delegated_agent_admissions WHERE kind='native' AND state='admitted'",
          )
          .get()!.count,
    ),
  ).toBe(0)
})

test("a full shared capacity slot leaves Gambit research queued and returns without blocking", async () => {
  const fixture = await serviceFixture()
  setProjectSetting(fixture.repository, PROJECT_KEY, "limit", 1)
  const occupied = await fixture.capacity.ensureNativeQueued({
    parentSessionID: "ses_existing",
    toolCallID: "existing-builder",
    agent: "gambit-builder",
    description: "Existing admitted native work",
  })
  expect(await fixture.capacity.tryAdmitNative(occupied)).toBe("admitted")

  expect((await fixture.service.initialize({ sessionID: "parent" })).ok).toBe(true)
  await fixture.service.tick()
  expect(fixture.service.store.openRun(PROJECT_KEY)?.state).toBe("waiting-capacity")
  expect(fixture.host.child()).toBeUndefined()

  expect(await fixture.capacity.releaseNativeRequest(occupied)).toBe(true)
  await fixture.service.tick()
  expect(fixture.service.store.openRun(PROJECT_KEY)?.state).toBe("running")
  expect(fixture.host.child()).toMatchObject({ agent: "gambit-builder" })
})

test("a reloaded coordinator settles provider failure as partial and retains usable candidates", async () => {
  const fixture = await serviceFixture()
  expect((await fixture.service.initialize({ sessionID: "parent" })).ok).toBe(true)
  await fixture.service.tick()
  expect(fixture.service.store.openRun(PROJECT_KEY)?.state).toBe("running")
  fixture.host.finish("failed")

  const restarted = fixture.newService()
  await restarted.tick()
  expect(restarted.store.latestRun(PROJECT_KEY)?.state).toBe("partial")
  expect(restarted.store.latestRun(PROJECT_KEY)?.error).toContain("failed")
  expect(restarted.store.candidates(PROJECT_KEY)).toHaveLength(1)
  expect(restarted.store.openRun(PROJECT_KEY)).toBeUndefined()
})

test("a lost prompt acknowledgement retains the same native run and its admission", async () => {
  const fixture = await serviceFixture()
  const prompt = fixture.host.host.prompt
  fixture.host.host.prompt = async (input) => {
    await prompt(input)
    throw new Error("prompt response lost after admission")
  }
  await fixture.service.initialize({ sessionID: "parent" })
  const run = fixture.service.store.openRun(PROJECT_KEY)!
  await fixture.service.tick()
  expect(fixture.service.store.openRun(PROJECT_KEY)?.id).toBe(run.id)
  expect(await fixture.capacity.nativeExecution(run.sessionID)).toBeDefined()
  fixture.host.finish()
  await fixture.newService().tick()
  expect(fixture.service.store.latestRun(PROJECT_KEY)?.state).toBe("completed")
})

test("Off during native creation prevents a subsequent research prompt", async () => {
  const fixture = await serviceFixture({ autoFinish: true })
  await fixture.service.initialize({ sessionID: "parent" })
  await fixture.service.tick()
  await fixture.service.tick()
  await fixture.service.reviewNow({ sessionID: "parent" })
  const create = fixture.host.host.create
  let prompted = false
  fixture.host.host.create = async (input) => {
    await fixture.service.setReviewInterval({ sessionID: "parent", interval: "off" })
    return create(input)
  }
  fixture.host.host.prompt = async () => {
    prompted = true
  }
  await fixture.service.tick()
  await fixture.service.tick()
  expect(prompted).toBe(false)
  expect(fixture.service.store.openRun(PROJECT_KEY)).toBeUndefined()
  expect(fixture.service.store.latestRun(PROJECT_KEY)?.state).toBe("cancelled")
})

test("Off while native capacity is being acquired releases the late admission", async () => {
  const fixture = await serviceFixture({ autoFinish: true })
  await fixture.service.initialize({ sessionID: "parent" })
  await fixture.service.tick()
  await fixture.service.tick()
  await fixture.service.reviewNow({ sessionID: "parent" })
  const queue = fixture.capacity.ensureNativeQueued.bind(fixture.capacity)
  fixture.capacity.ensureNativeQueued = async (input) => {
    await fixture.service.setReviewInterval({ sessionID: "parent", interval: "off" })
    return queue(input)
  }
  await fixture.service.tick()
  expect(fixture.service.store.latestRun(PROJECT_KEY)?.state).toBe("cancelled")
  const latest = fixture.service.store.latestRun(PROJECT_KEY)!
  expect(await fixture.capacity.nativeExecution(latest.sessionID)).toBeUndefined()
  expect(
    fixture.repository.read(
      (db) =>
        db
          .query<{ n: number }, []>(
            "SELECT count(*) AS n FROM delegated_agent_admissions WHERE state='admitted'",
          )
          .get()!.n,
    ),
  ).toBe(0)
})

test("a transient native reply read does not turn completed research into a failed run", async () => {
  const fixture = await serviceFixture({ autoFinish: true })
  await fixture.service.initialize({ sessionID: "parent" })
  await fixture.service.tick()
  const reply = fixture.host.host.reply
  fixture.host.host.reply = async () => {
    throw new Error("Native reader temporarily unavailable")
  }
  await fixture.service.tick()
  expect(fixture.service.store.openRun(PROJECT_KEY)?.state).toBe("running")
  fixture.host.host.reply = reply
  await fixture.service.tick()
  expect(fixture.service.store.latestRun(PROJECT_KEY)?.state).toBe("completed")
  expect(fixture.service.store.candidates(PROJECT_KEY)).toHaveLength(1)
})

test("core disposal drains an in-flight creation without prompting or abandoning its durable run", async () => {
  const fixture = await serviceFixture()
  await fixture.service.initialize({ sessionID: "parent" })
  let entered: () => void = () => {}
  let release: () => void = () => {}
  const creating = new Promise<void>((resolve) => {
    entered = resolve
  })
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const create = fixture.host.host.create
  fixture.host.host.create = async (input) => {
    entered()
    await held
    return create(input)
  }
  const tick = fixture.service.tick()
  await creating
  const disposing = fixture.service.dispose()
  release()
  await Promise.all([tick, disposing])
  expect(fixture.host.promptText()).toBe("")
  expect(fixture.service.store.openRun(PROJECT_KEY)?.state).toBe("creating")
  const restarted = fixture.newService()
  await restarted.tick()
  expect({
    state: restarted.store.openRun(PROJECT_KEY)?.state,
    error: restarted.store.openRun(PROJECT_KEY)?.error,
  }).toEqual({ state: "running", error: null })
})

test("weekly no-parent review settles as visible deferral without acquiring capacity", async () => {
  const fixture = await serviceFixture({ autoFinish: true })
  expect((await fixture.service.initialize({ sessionID: "parent" })).ok).toBe(true)
  await fixture.service.tick()
  await fixture.service.tick()
  expect(fixture.service.store.latestRun(PROJECT_KEY)?.state).toBe("completed")

  fixture.host.setParentLive(false)
  fixture.service.store.setSettings(PROJECT_KEY, { nextDueAt: NOW - 1 })
  await fixture.service.tick()
  expect(fixture.service.store.latestRun(PROJECT_KEY)).toMatchObject({
    purpose: "review",
    state: "deferred-no-parent",
    error: expect.stringContaining("parent"),
  })
  expect(fixture.service.store.openRun(PROJECT_KEY)).toBeUndefined()
  expect(
    fixture.repository.read(
      (db) =>
        db
          .query<{ count: number }, []>(
            "SELECT COUNT(*) AS count FROM delegated_agent_admissions WHERE kind='native' AND state='admitted'",
          )
          .get()!.count,
    ),
  ).toBe(0)
})

test("weekly review skips unchanged data and Off prevents the next dispatch", async () => {
  const fixture = await serviceFixture({ autoFinish: true })
  await fixture.service.initialize({ sessionID: "parent" })
  await fixture.service.tick()
  await fixture.service.tick()
  fixture.service.store.setSettings(PROJECT_KEY, { nextDueAt: NOW - 1 })
  await fixture.service.tick()
  expect(fixture.service.store.latestRun(PROJECT_KEY)).toMatchObject({
    purpose: "review",
    state: "completed",
    replyText: expect.stringContaining("skipped inference"),
  })
  await fixture.service.setReviewInterval({ sessionID: "parent", interval: "off" })
  expect(fixture.service.store.openRun(PROJECT_KEY)).toBeUndefined()
  await fixture.service.tick()
  expect(fixture.service.store.openRun(PROJECT_KEY)).toBeUndefined()
})

test("candidate provenance selects the matching workspace for a shared package version", async () => {
  const fixture = await serviceFixture()
  const inventory = await scanPackageUsage({
    root: fixture.projectDirectory,
    source: { include: ["packages/**/*.js"], exclude: [] },
    read: inventoryReader(fixture.projectDirectory),
  })
  // Independent candidate-validation input: two workspace rows for the same package version.
  const app = inventory.packages.find((entry) => entry.name === "solid-js")!
  inventory.packages.push({
    ...app,
    workspace: "packages/other",
    apis: ["onMount"],
    locations: [{ path: "packages/other/main.js", line: 1, sourceClass: "product", apis: [] }],
  })
  const reply = await fixture.host.host.reply("unused")
  const result = parseBuilderResult(
    reply!.text
      .replaceAll("createSignal", "onMount")
      .replaceAll("packages/app/src/main.js", "packages/other/main.js"),
    inventory,
  )
  expect(result.invalid).toEqual([])
  expect(result.candidates[0]?.use.workspace).toBe("packages/other")
})

test("the registered Builder uses only its configured model and read-only research permissions", async () => {
  let updatedID = ""
  const agent: Record<string, unknown> = {}
  const editor = {
    update: (id: string, update: (value: Record<string, unknown>) => void) => {
      updatedID = id
      update(agent)
    },
  }
  const ctx = {
    agent: {
      transform: (callback: (value: typeof editor) => void) => Effect.sync(() => callback(editor)),
    },
  }
  await Effect.runPromise(
    registerGambitBuilder(ctx as never, () => ({
      scope: "project",
      revision: 1,
      route: ROUTE,
    })).pipe(Effect.scoped),
  )
  expect(updatedID).toBe("gambit-builder")
  expect(agent.model).toMatchObject(ROUTE)
  expect(agent.mode).toBe("subagent")
  expect(agent.hidden).toBe(true)
  expect(GAMBIT_BUILDER_PERMISSIONS).toContainEqual({
    action: "websearch",
    resource: "*",
    effect: "allow",
  })
  expect(GAMBIT_BUILDER_PERMISSIONS).toContainEqual({
    action: "edit",
    resource: "*",
    effect: "deny",
  })
  expect(GAMBIT_BUILDER_PERMISSIONS).toContainEqual({
    action: "subagent",
    resource: "*",
    effect: "deny",
  })
  expect(GAMBIT_BUILDER_PERMISSIONS).toContainEqual({
    action: "lz-complete-gambit-builder",
    resource: "*",
    effect: "allow",
  })
  expect(GAMBIT_BUILDER_PERMISSIONS).toContainEqual({
    action: "lz-*",
    resource: "*",
    effect: "deny",
  })
})

test("Gambit Builder exposes an exact shared Models assignment with project override", async () => {
  const fixture = await serviceFixture()
  const mappings = new ModelMappingStore(fixture.repository)
  const shared = mappings.update({
    target: { scope: "shared" },
    persona: "gambit-builder",
    expectedRevision: 0,
    route: ROUTE,
  })
  expect(shared.status).toBe("updated")
  if (shared.status !== "updated") throw new Error("Shared Builder route did not save")

  const sharedSettings = assignmentSettingsOf(
    [
      {
        layer: "host",
        subject: "gambit-builder",
        task_id: "",
        record: { reachable: true, model: null, pluginDefault: false },
      },
      { layer: "shared", subject: "gambit-builder", task_id: "", record: shared.mapping },
    ],
    fixture.projectDirectory,
    null,
  )
  expect(sharedSettings.agents?.find((agent) => agent.agentID === "gambit-builder")).toMatchObject({
    model: ROUTE,
    source: "shared",
  })

  const projectRoute = { providerID: "openai", id: "gpt-4o", variant: "low" }
  expect(
    mappings.update({
      target: { scope: "project" },
      persona: "gambit-builder",
      expectedRevision: 0,
      route: projectRoute,
    }).status,
  ).toBe("updated")
  expect(mappings.agentRoute("gambit-builder")).toMatchObject({
    scope: "project",
    route: projectRoute,
  })
})

test("registered Gambits RPC authorizes the live parent and controls the durable coordinator", async () => {
  const fixture = await serviceFixture()
  let handlers: Record<string, (...args: unknown[]) => Effect.Effect<unknown>> | undefined
  const ctx = {
    session: {
      get: ({ sessionID }: { sessionID: Session.ID }) =>
        Effect.succeed({
          id: sessionID,
          projectID: PROJECT_ID,
          agent: "architect",
          time: { archived: undefined },
        }),
    },
    permission: { assert: () => Effect.void },
    rpc: {
      register: (_definition: unknown, implementation: unknown) => {
        handlers = implementation as typeof handlers
        return Effect.succeed({} as never)
      },
    },
  } as unknown as Plugin.Context
  await Effect.runPromise(
    Effect.scoped(registerGambits(ctx, fixture.service, PROJECT_ID, fixture.projectDirectory)),
  )
  const initialize = handlers?.initialize
  const read = handlers?.read
  if (!initialize || !read) throw new Error("Gambits RPC handlers were not registered")
  const started = await Effect.runPromise(initialize({ sessionID: PARENT_SESSION_ID }))
  expect(started).toMatchObject({ ok: true, runID: expect.any(String) })
  expect(await Effect.runPromise(read({ sessionID: PARENT_SESSION_ID }))).toMatchObject({
    projectKey: PROJECT_KEY,
    reviewInterval: "weekly",
    latestRun: { state: "queued", route: ROUTE },
  })
})

test("the registered project-instruction delivery applies the Builder's own supplement", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lazers-gambit-supplement-"))
  roots.push(directory)
  const repository = new TaskRepository(join(directory, "tasks.sqlite"), directory)
  repositories.push(repository)
  const { key } = await registerProject(repository, {
    directory,
    opencodeProjectID: PROJECT_ID,
  })
  writeProjectAgentSupplement(repository, {
    projectKey: key,
    agentID: "gambit-builder",
    expectedRevision: 0,
    instructions: "Prefer official documentation for the exact installed version.",
  })
  const sessionID = Session.ID.make("ses_gambit_supplement")
  const entries = new Map<string, string>()
  let prompt: ((input: { sessionID: Session.ID }) => Effect.Effect<void>) | undefined
  const ctx = {
    session: {
      hook: (name: string, callback: typeof prompt) => {
        if (name === "prompt") prompt = callback
        return Effect.void
      },
      get: () =>
        Effect.succeed({
          projectID: PROJECT_ID,
          agent: "gambit-builder",
          location: { directory },
        }),
      instructions: {
        entry: {
          list: () =>
            Effect.succeed([...entries].map(([entryKey, value]) => ({ key: entryKey, value }))),
          put: ({ key: entryKey, value }: { key: string; value: string }) =>
            Effect.sync(() => entries.set(entryKey, value)),
          remove: ({ key: entryKey }: { key: string }) =>
            Effect.sync(() => entries.delete(entryKey)),
        },
      },
    },
  } as unknown as Pick<Plugin.Context, "session">
  await Effect.runPromise(
    Effect.scoped(registerProjectAgentInstructionDelivery(ctx, repository, PROJECT_ID)),
  )
  if (!prompt) throw new Error("Project supplement prompt hook was not registered")
  await Effect.runPromise(prompt({ sessionID }))
  expect(entries.get("lazers-project-agent-supplement")).toContain(
    "Prefer official documentation for the exact installed version.",
  )
})

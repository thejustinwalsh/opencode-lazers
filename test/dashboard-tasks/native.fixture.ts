/** Public pinned-native operator admission and worktree result/recovery, without model inference. */
import assert from "node:assert/strict"
import { mkdirSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { Effect, Exit, Scope } from "effect"
import { OpenCode } from "@opencode/client"
import type { Plugin } from "@opencode/plugin/effect"
// The pinned SDK embeds the real HTTP handlers without listening on a socket.
import { EmbeddedHost } from "../../node_modules/@opencode/sdk/dist/internal/host.js"
import { nativeHost, type NativeInboxDependencies } from "../../src/runner/native.ts"
import { registerWorker } from "../../src/runner/roles.ts"
import { registerArchitect } from "../../src/architect.ts"
import { TaskRuntime } from "../../src/runner/runtime.ts"
import { RunnerStore } from "../../src/runner/store.ts"
import { TaskRepository } from "../../src/storage.ts"
import { installRequiredDatabase } from "../../src/storage/installation/required.ts"
import { PlanInput } from "../../src/runner/schema.ts"
import { Tasks } from "../../src/tasks/contract.ts"
import { registerTaskReads } from "../../src/tasks/rpc.ts"
import { registerProject } from "../../src/project-key.ts"
import { acquireCore } from "../../src/core/registry.ts"
import { validProposal } from "../proposal.ts"
import { gitAsync } from "../../src/runner/artifacts.ts"

const root = realpathSync(process.argv[2]!)
const project = join(root, "project")
mkdirSync(join(root, "config"), { recursive: true })
const clone = Bun.spawnSync(["git", "clone", "--shared", process.cwd(), project])
assert.equal(clone.exitCode, 0, clone.stderr.toString())
const base = await gitAsync(project, ["rev-parse", "HEAD"])
const branch = "fixture-root"
await gitAsync(project, ["switch", "-c", branch])
const repository = new TaskRepository(join(root, "tasks.sqlite"), project)
const contexts = new Map<string, Plugin.Context>()
const nativeScope = Effect.runSync(Scope.make())
const hostErrors: unknown[] = []
const embedded = await Effect.runPromise(
  EmbeddedHost.create({
    log: {
      level: "error",
      emit: (entry) => {
        hostErrors.push(entry)
      },
    },
    app: { version: "2.4.2" },
    database: { path: join(root, "native.sqlite") },
    config: {
      directory: join(root, "config"),
      project: false,
      claude: false,
      content: JSON.stringify({
        model: "fixture/m",
        providers: {
          fixture: {
            package: "aisdk:@ai-sdk/openai-compatible",
            settings: { baseURL: "https://no-inference.invalid/v1", apiKey: "fixture" },
            models: { m: {} },
          },
        },
      }),
    },
    models: { fetch: false },
    fs: { filewatcher: false },
    fetch: Object.assign(
      async () => {
        throw new Error("This probe must not run inference")
      },
      { preconnect() {} },
    ),
    plugins: [
      {
        id: "dashboard-tasks-native-probe",
        effect: (ctx) =>
          Effect.sync(() => {
            contexts.set(ctx.location.directory, ctx)
          }),
      },
    ],
  }).pipe(Effect.provideService(Scope.Scope, nativeScope)),
)
const endpoint = "http://embedded.local"
const client = OpenCode.make({
  baseUrl: endpoint,
  fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
    embedded.fetch(input instanceof Request ? input : new Request(input, init))) as typeof fetch,
})
const dependencies: NativeInboxDependencies = {
  discover: async () => ({ url: endpoint, auth: undefined }),
  make: () => client as ReturnType<NativeInboxDependencies["make"]>,
  processID: () => process.pid,
}
let runtime: TaskRuntime | undefined
let releaseProvider: (() => Promise<void>) | undefined
try {
  const location = { directory: project }
  const info = await client.location.get({ location })
  installRequiredDatabase(repository, {
    projectDirectory: project,
    projectID: info.project.id,
    options: {},
  })
  const store = new RunnerStore(repository)
  for (let n = 0; !contexts.has(project) && n < 500; n++) await Bun.sleep(10)
  const ctx = contexts.get(project)
  assert.ok(ctx, "native plugin did not activate")
  const registration = await registerProject(repository, {
    directory: project,
    opencodeProjectID: info.project.id,
  })
  // The registry records this actual native location as loaded, exactly as the project core does.
  const provider = acquireCore({
    key: `native-task-probe:${repository.path}`,
    projectDirectory: project,
    databasePath: repository.path,
    directory: project,
    ctx,
    create: () => ({ core: {}, dispose: () => {} }),
  })
  releaseProvider = () => provider.release()
  let creates = 0
  let nativeDirectory: string | undefined
  const losingContext = {
    ...ctx,
    worktree: {
      ...ctx.worktree,
      create: (input: Parameters<typeof ctx.worktree.create>[0]) => {
        creates++
        assert.ok(input.directory && input.name)
        // Exercise the native allocator's authoritative collision-adjusted return, then lose it.
        mkdirSync(join(input.directory, input.name), { recursive: true })
        return ctx.worktree.create(input).pipe(
          Effect.flatMap((result) => {
            nativeDirectory = result.directory
            return Effect.fail(new Error("lost native worktree acknowledgement"))
          }),
        )
      },
    },
  } as Plugin.Context
  const losingHost = nativeHost(losingContext, repository, dependencies)
  const host = nativeHost(ctx, repository, dependencies)
  // Admission uses the pinned native session owner recovery. No worker prompt is allowed.
  const admission = new TaskRuntime(store, host, info.project.id, undefined, {
    fallowReview: "off",
    requestTick: async () => {},
  })
  runtime = admission
  await Effect.runPromise(
    Effect.gen(function* () {
      const routes = () => ({
        scope: "project" as const,
        revision: 1,
        route: { providerID: "fixture", id: "m" },
      })
      yield* registerArchitect(ctx, routes)
      yield* registerWorker(ctx, store, routes)
      yield* registerTaskReads(ctx, repository, admission)
    }).pipe(Effect.provideService(Scope.Scope, nativeScope)),
  )
  const makeTask = (workspace: string) =>
    repository.insert({
      schemaVersion: 1,
      id: crypto.randomUUID(),
      revision: 1,
      status: "submitted",
      createdAt: new Date().toISOString(),
      provenance: {
        projectID: info.project.id,
        projectDirectory: project,
        workspaceDirectory: workspace,
        sessionID: "ses_absent_task_origin",
        startingRevision: { kind: "git", commit: base },
      },
      proposal: { ...validProposal(), persona: "systems" },
    })
  const target = { kind: "project" as const, key: registration.key, directory: project }
  const task = makeTask(join(root, "removed-origin"))
  const rpc = client.rpc(Tasks)
  const request = { target, taskID: task.id, revision: 1 as const }
  const chooser = await rpc.startOperator(request, { location })
  assert.equal(chooser.status, "source_required")
  assert.equal(store.execution(task.id), undefined, "chooser/cancel created an execution")
  if (chooser.status !== "source_required") throw new Error("source chooser unavailable")
  const choice = chooser.choices.find((item) => item.kind === "branch")!
  assert.deepEqual(choice, { kind: "branch", directory: project, branch, head: base })
  const started = await rpc.startOperator({ ...request, source: choice }, { location })
  assert.equal(started.status, "started")
  if (started.status !== "started" && started.status !== "existing")
    throw new Error("Start did not admit")
  const planID = started.planID
  const saved = PlanInput.parse(JSON.parse(store.plan(planID)!.body))
  assert.equal(saved.workspaceMode, "isolated")
  assert.equal(saved.home?.directory, project)
  assert.equal(saved.home?.creatorSessionID, undefined)
  assert.equal(saved.home?.origin, "operator")
  assert.notEqual(store.plan(planID)!.owner, "ses_absent_task_origin")
  const replay = await rpc.startOperator(request, { location })
  assert.equal(replay.status, "existing")
  if (replay.status === "existing") assert.equal(replay.planID, planID)
  await assert.rejects(
    rpc.startOperator(
      {
        ...request,
        target: { ...target, key: "foreign" },
      },
      { location },
    ),
  )
  await assert.rejects(
    rpc.startOperator(
      {
        ...request,
        target: { ...target, directory: join(root, "sibling") },
      },
      { location },
    ),
  )
  await admission.stop()
  // Same persisted plan, real native create commits before ACK loss. Reopen to reconcile it.
  const lost = new TaskRuntime(store, losingHost, info.project.id, undefined, {
    fallowReview: "off",
    requestTick: async () => {},
  })
  runtime = lost
  await lost.tick()
  assert.equal(creates, 1)
  assert.equal(store.attempts(planID).length, 1)
  await lost.stop()
  // A replacement runtime takes over only after the departed scheduler's lease expires.
  store.atomic((db) => db.query("UPDATE runner_leases SET expires_at=0").run())
  const observedHost = {
    ...host,
    prompt: async () => {
      throw new Error("probe stops before inference")
    },
  }
  const reopened = new TaskRuntime(store, observedHost, info.project.id, undefined, {
    fallowReview: "off",
    requestTick: async () => {},
  })
  runtime = reopened
  await reopened.tick()
  const attempt = store.attempts(planID)[0]!
  assert.ok(nativeDirectory, "native allocation did not complete")
  assert.ok(nativeDirectory.endsWith("-2"), "fixture did not force a native collision")
  assert.equal(
    attempt.workspace,
    nativeDirectory,
    JSON.stringify({
      plan: store.plan(planID)?.reason,
      effects: store.effects(planID).filter((effect) => effect.kind === "worktree"),
    }),
  )
  assert.equal(await gitAsync(attempt.workspace, ["rev-parse", "HEAD"]), base)
  assert.equal(
    await gitAsync(attempt.workspace, ["branch", "--show-current"]),
    `${saved.startBranch}-${attempt.id}`,
  )
  assert.equal(creates, 1)
  assert.equal(
    (await host.worktrees()).filter((directory) => directory === attempt.workspace).length,
    1,
  )
  assert.equal(await gitAsync(project, ["branch", "--show-current"]), branch)
  console.log("PASS native sessionless source choice, admission, replay and lost worktree ACK")
} catch (error) {
  for (const entry of hostErrors) console.error(entry)
  throw error
} finally {
  await runtime?.stop()
  await releaseProvider?.()
  await Effect.runPromise(Scope.close(nativeScope, Exit.void))
  repository.close()
}
// The pinned embedded host retains process handles after its scope closes.
process.exit(0)

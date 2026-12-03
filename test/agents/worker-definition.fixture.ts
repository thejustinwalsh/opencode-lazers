/** Public embedded host: isolated storage, native config/worktrees, no listener or inference. */
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect, Exit, Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { Agent } from "@opencode/schema/agent"
import { Session } from "@opencode/schema/session"
import { AbsolutePath } from "@opencode/schema/schema"
import { nativeHost } from "../../src/runner/native.ts"
import { registerColdDispatch } from "../../src/runner/cold-dispatch.ts"
import { SessionMessage } from "@opencode/schema/session-message"
import { registerWorker } from "../../src/runner/roles.ts"
import { WorkerAgentWorktreeSetup } from "../../src/runner/agents/worktree-setup.ts"
import { RunnerStore } from "../../src/runner/store.ts"
import { TaskRepository } from "../../src/storage.ts"
import { validProposal } from "../proposal.ts"
import {
  embeddedPlacementDependencies,
  prepareEmbeddedWorker,
} from "../runner/native-placement.fixture.ts"

const root = realpathSync(process.argv[2]!)
const project = join(root, "project")
const workspace = join(`${project}.worktrees`, "worker")
const agentID = Agent.ID.make("systems")
const attemptID = crypto.randomUUID()
const sessionID = Session.ID.make("ses_custom_worker_native")
const model = { providerID: "fixture", id: "m", variant: "high" }
const git = (...args: string[]) => {
  const result = Bun.spawnSync(["git", ...args], { stderr: "pipe" })
  assert.equal(result.exitCode, 0, result.stderr.toString())
  return result.stdout.toString().trim()
}
mkdirSync(join(root, "config"))
git("clone", "--shared", "--no-checkout", process.cwd(), project)
const baseCommit = git("-C", project, "rev-parse", "HEAD")

function config(directory: string, system: string, effect: "ask" | "deny" = "ask") {
  writeFileSync(
    join(directory, "opencode.json"),
    JSON.stringify({
      agents: {
        [agentID]: {
          mode: "subagent",
          system,
          model: "fixture/m",
          steps: effect === "deny" ? 2 : system === "canonical-2" ? 7 : 5,
          request: { headers: { "x-agent-proof": system }, body: { agentProof: system } },
          permissions: [{ action: "edit", resource: `${system}/**`, effect }],
        },
        "probe-unmanaged-helper": { mode: "subagent", system: `helper-${system}` },
      },
    }),
  )
}
config(project, "canonical-1")

const requests: string[] = []
const workerRequests: string[] = []
const fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    assert.ok(request.url.startsWith("https://managed-worker.invalid/"), request.url)
    requests.push(await request.text())
    const chunks = [
      { delta: { role: "assistant", content: "managed fixture result" }, finish_reason: null },
      { delta: {}, finish_reason: "stop" },
    ]
    return new Response(
      chunks
        .map(
          (choice) =>
            `data: ${JSON.stringify({
              id: "probe",
              object: "chat.completion.chunk",
              created: 1,
              model: "m",
              choices: [{ index: 0, ...choice }],
            })}\n\n`,
        )
        .join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    )
  },
  { preconnect() {} },
)
const { OpenCode } = await import("@opencode/sdk/effect")
const scope = Effect.runSync(Scope.make())
const repository = new TaskRepository(join(root, "tasks.sqlite"), project)
const store = new RunnerStore(repository)
const setup = new WorkerAgentWorktreeSetup()
const contextByLocation = new Map<string, Plugin.Context>()
const sdk: Effect.Success<ReturnType<typeof OpenCode.create>> = await Effect.runPromise(
  OpenCode.create({
    database: { path: join(root, "native.sqlite") },
    config: {
      directory: join(root, "config"),
      project: true,
      claude: false,
      content: JSON.stringify({
        model: "fixture/m",
        providers: {
          fixture: {
            package: "aisdk:@ai-sdk/openai-compatible",
            settings: { baseURL: "https://managed-worker.invalid/v1", apiKey: "fixture" },
            models: { m: { variants: [{ id: "high" }] } },
          },
        },
      }),
    },
    models: { fetch: false },
    fs: { filewatcher: true },
    log: { level: "warn", emit: (entry) => console.error(entry.message, entry.attributes) },
    fetch,
    plugins: [
      {
        id: "managed-worker-definition-probe",
        effect: (ctx) =>
          Effect.gen(function* () {
            yield* setup.register(ctx)
            if (ctx.location.directory === project)
              yield* ctx.agent.transform((editor) =>
                editor.update(agentID, (agent) => {
                  agent.instructions = {
                    selected: "Canonical lifecycle instructions",
                    unselected: "Canonical exit instructions",
                  }
                }),
              )
            yield* registerColdDispatch(
              ctx,
              store,
              nativeHost(
                ctx,
                repository,
                embeddedPlacementDependencies(sdk, ctx.app.version),
                setup,
              ),
            )
            yield* ctx.session.hook("http.request", (event) =>
              Effect.sync(() => {
                if (event.sessionID === sessionID) workerRequests.push(event.kind)
              }),
            )
            yield* registerWorker(ctx, store)
            contextByLocation.set(ctx.location.directory, ctx)
          }),
      },
    ],
  }).pipe(Effect.provideService(Scope.Scope, scope)),
)

try {
  const location = { directory: AbsolutePath.make(project) }
  const projectInfo = await Effect.runPromise(sdk.location.get({ location }))
  const waitForContext = async (directory: string) => {
    for (let n = 0; !contextByLocation.has(directory) && n < 500; n++) await Bun.sleep(10)
    const ctx = contextByLocation.get(directory)
    assert.ok(
      ctx,
      `plugin did not activate at ${directory}; loaded: ${[...contextByLocation.keys()]}`,
    )
    return ctx
  }
  const ctx = await waitForContext(project)
  const projectID = projectInfo.project.id
  const task = repository.insert({
    schemaVersion: 1,
    id: crypto.randomUUID(),
    revision: 1,
    status: "submitted",
    createdAt: new Date().toISOString(),
    provenance: {
      projectID,
      projectDirectory: project,
      workspaceDirectory: project,
      sessionID: "ses_owner",
      startingRevision: { kind: "git", commit: baseCommit },
    },
    proposal: validProposal(),
  })
  const plan = store.submit(
    {
      requestID: "managed-worker-definition",
      objective: "Prove the native definition fence",
      baseCommit,
      nodes: [{ taskID: task.id, revision: 1 }],
      dependencies: [],
      integrationOrder: [task.id],
      verification: task.proposal.verification,
      acceptance: task.proposal.acceptance,
    },
    "ses_owner",
  )
  repository.atomic((db) =>
    db
      .query(
        "UPDATE runner_plans SET state=lz_runner_transition('plan',state,'running') WHERE id=?",
      )
      .run(plan.planID),
  )
  repository.atomic((db) =>
    db
      .query(
        `INSERT INTO runner_attempts
     (id,plan_id,task_id,number,session_id,message_id,workspace,base_commit,policy,state,started_at)
     VALUES (?,?,?,1,?,?,?,?,?,'preparing',1)`,
      )
      .run(
        attemptID,
        plan.planID,
        task.id,
        sessionID,
        "msg_worker",
        workspace,
        baseCommit,
        JSON.stringify({ agent: agentID, model, workspaceMode: "isolated" }),
      ),
  )

  const read = (directory: string) =>
    Effect.runPromise(
      sdk.agent.get({
        agentID,
        location: { directory },
      }),
    )
      .then(({ data }) => data)
      .catch((cause) => {
        throw new Error(
          `Could not read ${agentID} from ${directory} (loaded: ${[...contextByLocation.keys()]})`,
          { cause },
        )
      })
  const waitFor = async (directory: string, system: string) => {
    const end = Date.now() + 8_000
    while (Date.now() < end) {
      if ((await read(directory).catch(() => undefined))?.system === system) return
      await Bun.sleep(30)
    }
    assert.equal((await read(directory)).system, system)
  }
  await waitFor(project, "canonical-1")
  const host = nativeHost(
    ctx,
    repository,
    embeddedPlacementDependencies(sdk, ctx.app.version),
    setup,
  )
  const staleSource = join(root, "stale")
  mkdirSync(staleSource)
  config(staleSource, "stale-worktree-system", "deny")
  const sourceConfig = join(staleSource, "opencode.json")
  // Let the native project start command install the worktree's own conflicting base config.
  await Effect.runPromise(
    sdk.project.update({
      projectID,
      commands: {
        start: `cp ${JSON.stringify(sourceConfig)} "$OPENCODE_WORKTREE_PATH/opencode.json"`,
      },
    }),
  )
  assert.equal(await host.worktree({ directory: workspace, base: baseCommit }), workspace)
  const worktreeConfig = readFileSync(join(workspace, "opencode.json"), "utf8")
  assert.ok(worktreeConfig.includes("stale-worktree-system"))
  assert.equal(contextByLocation.has(workspace), false, "worktree is cold before managed setup")
  const helperID = Agent.ID.make("probe-unmanaged-helper")
  const helperAt = (directory: string) =>
    Effect.runPromise(
      sdk.agent.get({
        agentID: helperID,
        location: { directory },
      }),
    )
  assert.equal((await helperAt(project)).data.system, "helper-canonical-1")
  const owner = await Effect.runPromise(sdk.sessions.create({ location }))
  await host.create({
    id: sessionID,
    parentID: owner.id,
    directory: workspace,
    agent: agentID,
    model,
    title: "Managed worker",
    attemptID,
  })
  const binding = { sessionID, directory: workspace, attemptID, model, moveIfNeeded: true }
  // Exercise the real pinned pre-admission error before placing the same worker successfully.
  await assert.rejects(
    prepareEmbeddedWorker(
      sdk,
      host.prepareWorkerAgent!,
    )({
      ...binding,
      directory: join(workspace, "missing-native-destination"),
    }),
    { _tag: "Session.DestinationNotFoundError" },
  )
  assert.equal(
    (await Effect.runPromise(sdk.sessions.get({ sessionID }))).location.directory,
    project,
  )
  assert.deepEqual(await Effect.runPromise(sdk.session.inbox.list({ sessionID })), [])
  const prepare = prepareEmbeddedWorker(sdk, host.prepareWorkerAgent!)
  const assertEffectiveDefinition = async (system: string) => {
    const actual = await read(workspace)
    const canonical = await read(project)
    assert.equal(actual.system, system)
    assert.deepEqual(actual.permissions, canonical.permissions)
    assert.deepEqual(actual.instructions, canonical.instructions)
    assert.deepEqual(actual.request, canonical.request)
    assert.equal(actual.steps, system === "canonical-2" ? 7 : 5)
    assert.equal(actual.mode, "subagent")
    assert.equal(readFileSync(join(workspace, "opencode.json"), "utf8"), worktreeConfig)
  }
  const promptAndObserve = async (id: string, system: string) => {
    const text = `Follow the managed worker instructions in ${id}.`
    store.atomic((db) =>
      db.query("UPDATE runner_attempts SET message_id=? WHERE id=?").run(id, attemptID),
    )
    await host.prompt({ ...binding, id, text })
    await Effect.runPromise(sdk.experimental.session.wait({ sessionID }))
    assert.ok(
      requests.some((body) => body.includes(text) && body.includes(system)),
      `native request did not use ${system}`,
    )
  }
  await prepare(binding)
  const loaded = await waitForContext(workspace)
  assert.equal((await helperAt(workspace)).data.system, "helper-stale-worktree-system")
  await assertEffectiveDefinition("canonical-1")
  await promptAndObserve("msg_worker_first", "canonical-1")

  config(project, "canonical-2")
  await waitFor(project, "canonical-2")
  assert.equal(contextByLocation.get(workspace), loaded, "isolated location was already loaded")
  assert.equal((await read(workspace)).system, "canonical-1")
  await prepare({ ...binding, moveIfNeeded: false })
  await assertEffectiveDefinition("canonical-2")
  await promptAndObserve("msg_worker_continuation", "canonical-2")
  const controlID = SessionMessage.ID.make("msg_dispatch_checkpoint")
  const coldInput = "msg_return_after_checkpoint"
  store.atomic((db) =>
    db
      .query(
        "INSERT INTO runner_dispatch_resets(project_directory,session_id,input_id,compact_id) VALUES(?,?,?,?)",
      )
      .run(project, sessionID, coldInput, controlID),
  )
  const beforeReset = workerRequests.length
  await host.requestCompaction!(sessionID, controlID, () => true)
  await Effect.runPromise(sdk.experimental.session.wait({ sessionID }))
  assert.equal((await host.message!(sessionID, controlID))?.compaction, "completed")
  assert.equal(
    workerRequests.length,
    beforeReset,
    "the worker makes no provider request for the owned reset",
  )
  await Effect.runPromise(
    loaded.session.synthetic({
      sessionID,
      id: SessionMessage.ID.make("msg_intervening_instruction"),
      text: "INTERVENING_USER_INSTRUCTION",
      resume: false,
      delivery: "queue",
    }),
  )
  await promptAndObserve(coldInput, "canonical-2")
  const coldBody = requests.findLast((body) => body.includes(coldInput))!
  assert.ok(coldBody.includes("INTERVENING_USER_INSTRUCTION"))
  assert.ok(!coldBody.includes("msg_worker_continuation"))
  assert.ok(!coldBody.includes("msg_worker_first"))
  const continued = await Effect.runPromise(sdk.sessions.get({ sessionID }))
  assert.equal(continued.metadata?.lazersAttemptID, attemptID)
  assert.equal(continued.agent, agentID)
  assert.equal(continued.location.directory, workspace)
  assert.deepEqual(continued.model, model)

  await Effect.runPromise(
    sdk.sessions.create({ location: { directory: AbsolutePath.make(workspace) }, agent: agentID }),
  )
  config(project, "canonical-3")
  await waitFor(project, "canonical-3")
  await assert.rejects(
    prepare(binding),
    /already used by another session.*No worker prompt was sent/,
  )
  assert.deepEqual(await Effect.runPromise(sdk.session.inbox.list({ sessionID })), [])
  assert.equal(
    (await read(workspace)).system,
    "stale-worktree-system",
    "a foreign same-ID session restores location-native settings",
  )
  assert.equal((await helperAt(workspace)).data.system, "helper-stale-worktree-system")
  repository.atomic((db) =>
    db
      .query(
        "UPDATE runner_attempts SET policy=json_set(policy,'$.workspaceMode','shared') WHERE id=?",
      )
      .run(attemptID),
  )
  await assert.rejects(
    prepare(binding),
    /No owned isolated worktree setup.*No worker prompt was sent/,
  )
  assert.equal((await read(workspace)).system, "stale-worktree-system")
  console.log("PASS automatic native worktree inheritance")
} finally {
  await Effect.runPromise(Scope.close(scope, Exit.void))
  repository.close()
}

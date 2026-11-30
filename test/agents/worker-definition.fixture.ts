/** Public embedded host: isolated storage, native config/worktrees, no listener or inference. */
import assert from "node:assert/strict"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect, Exit, Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { Agent } from "@opencode/schema/agent"
import { Session } from "@opencode/schema/session"
import { AbsolutePath } from "@opencode/schema/schema"
import { nativeHost } from "../../src/runner/native.ts"
import { registerWorker } from "../../src/runner/roles.ts"
import { RunnerStore } from "../../src/runner/store.ts"
import { TaskRepository } from "../../src/storage.ts"
import { validProposal } from "../proposal.ts"

const root = realpathSync(process.argv[2]!)
const project = join(root, "project")
const workspace = join(`${project}.worktrees`, "worker")
const agentID = Agent.ID.make("systems")
const attemptID = crypto.randomUUID()
const sessionID = Session.ID.make("ses_custom_worker_native")
const model = { providerID: "fixture", id: "m" }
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
          permissions: [{ action: "edit", resource: "allowed/**", effect }],
        },
        "probe-unmanaged-helper": { mode: "subagent", system: `helper-${system}` },
      },
    }),
  )
}
config(project, "canonical-1")

const fetch = Object.assign(
  async () => {
    throw new Error("Unexpected network or inference")
  },
  { preconnect() {} },
)
const { OpenCode } = await import("@opencode/sdk/effect")
const scope = Effect.runSync(Scope.make())
const repository = new TaskRepository(join(root, "tasks.sqlite"), project)
const store = new RunnerStore(repository)
const contextByLocation = new Map<string, Plugin.Context>()
const sdk = await Effect.runPromise(
  OpenCode.create({
    database: { path: join(root, "native.sqlite") },
    config: {
      directory: join(root, "config"),
      project: true,
      claude: false,
      content: JSON.stringify({
        model: "fixture/m",
        providers: { fixture: { package: "aisdk:@ai-sdk/openai-compatible", models: { m: {} } } },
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
        JSON.stringify({ agent: agentID, model }),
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
  const host = nativeHost(ctx, repository)
  assert.equal(await host.worktree({ directory: workspace, base: baseCommit }), workspace)
  await Effect.runPromise(sdk.location.get({ location: { directory: workspace } }))
  const loaded = await waitForContext(workspace)
  await waitFor(workspace, "canonical-1")
  const helperID = Agent.ID.make("probe-unmanaged-helper")
  const helperAt = (directory: string) =>
    Effect.runPromise(
      sdk.agent.get({
        agentID: helperID,
        location: { directory },
      }),
    )
  assert.equal((await helperAt(project)).data.system, "helper-canonical-1")
  await assert.rejects(helperAt(workspace), /Agent not found/)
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
  const prepare = host.prepareWorkerAgent!
  await prepare(binding)

  config(project, "canonical-2")
  await waitFor(project, "canonical-2")
  assert.equal(contextByLocation.get(workspace), loaded, "isolated location was already loaded")
  assert.equal((await read(workspace)).system, "canonical-1")
  await assert.rejects(prepare(binding), /\(system\).*No worker prompt was sent/)

  config(workspace, "stale-worktree-system", "deny")
  await waitFor(workspace, "stale-worktree-system")
  assert.equal(contextByLocation.get(workspace), loaded)
  await assert.rejects(prepare(binding), /\(system, permissions\).*No worker prompt was sent/)
  assert.deepEqual(await Effect.runPromise(sdk.session.inbox.list({ sessionID })), [])
  assert.equal(
    (await read(workspace)).system,
    "stale-worktree-system",
    "guard never rewrites local config",
  )
  assert.equal((await helperAt(workspace)).data.system, "helper-stale-worktree-system")
  console.log("PASS native late config and already-loaded worker definition checks")
} finally {
  await Effect.runPromise(Scope.close(scope, Exit.void))
  repository.close()
}

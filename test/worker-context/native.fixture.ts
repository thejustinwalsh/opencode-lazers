/** Isolated pinned host; the only model transport is this in-process scripted provider. */
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect, Exit, Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { Agent } from "@opencode/schema/agent"
import { Session } from "@opencode/schema/session"
import { AbsolutePath } from "@opencode/schema/schema"
import { nativeHost } from "../../src/runner/native.ts"
import { TaskRepository } from "../../src/storage.ts"
import { installRequiredDatabase } from "../../src/storage/installation/required.ts"
import { workerScopeKey } from "../../src/runner/scope-narrowing/native-entry.ts"
import { RunnerStore } from "../../src/runner/store.ts"
import { validProposal } from "../proposal.ts"
import {
  embeddedPlacementDependencies,
  prepareEmbeddedWorker,
} from "../runner/native-placement.fixture.ts"

const root = process.argv[2]!
const project = join(root, "project")
let directory: string
let calls = 0
let late!: () => Promise<void>
const requests: string[] = []
let lateError: unknown
function completion(delta: unknown, tools = false) {
  return new Response(
    [delta, {}]
      .map(
        (delta, i) =>
          `data: ${JSON.stringify({
            id: "response",
            object: "chat.completion.chunk",
            created: 1,
            model: "m",
            choices: [
              { index: 0, delta, finish_reason: i ? (tools ? "tool_calls" : "stop") : null },
            ],
          })}\n\n`,
      )
      .join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  )
}
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    assert.ok(request.url.startsWith("https://worker-context.invalid/"), request.url)
    const body = await request.text()
    if (body.includes("Reply with only the title."))
      return completion({ role: "assistant", content: "Worker context probe" })
    calls++
    requests.push(body)
    if (calls === 1) {
      try {
        await late()
      } catch (error) {
        lateError = error
      }
    }
    const delta =
      calls === 1
        ? {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "read_probe",
                type: "function",
                function: {
                  name: "read",
                  arguments: JSON.stringify({ path: join(directory, "probe.txt") }),
                },
              },
            ],
          }
        : { role: "assistant", content: "done" }
    return completion(delta, calls === 1)
  },
  { preconnect() {} },
)
const { OpenCode } = await import("@opencode/sdk/effect")
const scope = Effect.runSync(Scope.make())
const repository = new TaskRepository(join(root, "tasks.sqlite"), project)
installRequiredDatabase(repository, {
  projectDirectory: project,
  projectID: "project",
  options: {},
})
let ctx!: Plugin.Context
let loaded!: () => void
const ready = new Promise<void>((resolve) => {
  loaded = resolve
})
try {
  const sdk = await Effect.runPromise(
    OpenCode.create({
      database: { path: join(root, "native.sqlite") },
      models: { fetch: false },
      fs: { filewatcher: false },
      config: {
        directory: join(root, "config"),
        project: false,
        content: JSON.stringify({
          model: "custom/m",
          policies: [{ action: "provider.use", resource: "*", effect: "allow" }],
          providers: {
            custom: {
              package: "aisdk:@ai-sdk/openai-compatible",
              settings: { baseURL: "https://worker-context.invalid/v1", apiKey: "test" },
              models: { m: {} },
            },
          },
        }),
      },
      plugins: [
        {
          id: "worker-context-probe",
          effect: (context) =>
            Effect.gen(function* () {
              ctx = context
              yield* ctx.agent.transform((editor) =>
                editor.update(Agent.ID.make("lazers-implementor"), (agent) => {
                  agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
                }),
              )
              loaded()
            }),
        },
      ],
    }).pipe(Effect.provideService(Scope.Scope, scope)),
  )
  await Effect.runPromise(sdk.location.get({ location: { directory: AbsolutePath.make(project) } }))
  const attemptID = crypto.randomUUID()
  const parent = await Effect.runPromise(
    sdk.session.create({
      location: { directory: AbsolutePath.make(project) },
    }),
  )
  await Promise.race([
    ready,
    Bun.sleep(5_000).then(() => {
      throw new Error("Native plugin did not activate on session creation")
    }),
  ])
  const model = { id: "m", providerID: "custom" }
  const initialHost = nativeHost(ctx, repository)
  const worktreeRoot = `${project}.worktrees`
  mkdirSync(worktreeRoot)
  directory = await initialHost.worktree({
    base: "main",
    directory: join(worktreeRoot, "scope-probe"),
  })
  writeFileSync(join(directory, "probe.txt"), "native source")
  const workerID = Session.ID.create()
  const sessionID = workerID
  await initialHost.create({
    id: workerID,
    parentID: parent.id,
    agent: "lazers-implementor",
    model,
    directory,
    title: "Native isolated scope probe",
    attemptID,
  })
  const session = await Effect.runPromise(ctx.session.get({ sessionID }))
  assert.equal(session.location.directory, project, "native child initially inherits parent")
  const base = { sessionID, attemptID, projectID: session.projectID, directory }
  const key = workerScopeKey(attemptID)
  const legacy = { ...base, key: `${key}-legacy`, text: "PROVEN-LEGACY" }
  const task = repository.insert({
    schemaVersion: 1,
    id: crypto.randomUUID(),
    revision: 1,
    status: "submitted",
    createdAt: new Date().toISOString(),
    provenance: {
      projectID: session.projectID,
      projectDirectory: project,
      workspaceDirectory: project,
      sessionID: "owner",
      startingRevision: { kind: "git", commit: "a".repeat(40) },
    },
    proposal: validProposal(),
  })
  const store = new RunnerStore(repository)
  const { planID } = store.submit(
    {
      requestID: "native-context",
      objective: "Native scope",
      baseCommit: "a".repeat(40),
      nodes: [{ taskID: task.id, revision: 1 }],
      dependencies: [],
      integrationOrder: [task.id],
      verification: task.proposal.verification,
      acceptance: task.proposal.acceptance,
    },
    "owner",
  )
  repository.atomic((db) =>
    db
      .query(
        `INSERT INTO runner_attempts
    (id,plan_id,task_id,number,session_id,message_id,workspace,base_commit,policy,state,started_at)
    VALUES(?,?,?,1,?,'original-input',?,'base','{"agent":"lazers-implementor"}','preparing',1)`,
      )
      .run(attemptID, planID, task.id, sessionID, directory),
  )
  repository.atomic((db) =>
    db
      .query("INSERT INTO runner_effects VALUES(?,?,?,?,?,'completed',?,'{}',0)")
      .run("legacy", planID, task.id, attemptID, "scope-instruction", JSON.stringify(legacy)),
  )
  const put = (key: string, value: string) =>
    Effect.runPromise(ctx.session.instructions.entry.put({ sessionID, key, value }))
  await put(legacy.key, legacy.text)
  await put(`${key}-user`, "USER-ENTRY")
  await put("other-plugin", "OTHER-ENTRY")
  let host = nativeHost(ctx, repository, embeddedPlacementDependencies(sdk, ctx.app.version))
  let lose = true
  const uncertain = nativeHost(
    {
      ...ctx,
      session: {
        ...ctx.session,
        instructions: {
          entry: {
            ...ctx.session.instructions.entry,
            remove: (input) =>
              ctx.session.instructions.entry.remove(input).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    if (lose) throw new Error("Lost removal acknowledgement")
                  }),
                ),
              ),
          },
        },
      },
    },
    repository,
  )
  late = async () => {
    const before = await Effect.runPromise(ctx.session.instructions.entry.list({ sessionID }))
    assert.ok(
      before.some((entry) => entry.key === legacy.key && entry.value === "USER-CHANGED-LEGACY"),
    )
    await put(legacy.key, legacy.text)
    const update = { ...base, key, text: "LATE-NARROW" }
    await assert.rejects(uncertain.updateInstruction(update), /Lost removal acknowledgement/)
    lose = false
    // A fresh adapter reconciles durable state after the lost native acknowledgement.
    host = nativeHost(ctx, repository)
    await host.updateInstruction(update)
    const entries = await Effect.runPromise(ctx.session.instructions.entry.list({ sessionID }))
    assert.equal(
      entries.some((entry) => entry.key === legacy.key),
      false,
    )
    assert.equal(entries.filter((entry) => entry.key === key).length, 1)
    assert.ok(entries.some((entry) => entry.key === `${key}-user`))
    assert.ok(entries.some((entry) => entry.key === "other-plugin"))
  }
  // Initial delivery also uses the same entry, before native prompt admission.
  // Leave the proven legacy entry for the late-update lost-removal exercise.
  const initial = { ...base, key, text: "INITIAL-SCOPE" }
  await assert.rejects(host.updateInstruction(initial), /not the owned worker attempt/)
  await prepareEmbeddedWorker(
    sdk,
    host.prepareWorkerAgent!,
  )({
    sessionID,
    directory,
    attemptID,
    model,
    moveIfNeeded: true,
  })
  assert.equal(
    (await Effect.runPromise(ctx.session.get({ sessionID }))).location.directory,
    directory,
  )
  const placement = await Effect.runPromise(
    sdk.message.list({ sessionID, type: "location-switched", limit: 2 }),
  )
  assert.equal(placement.data.length, 1, "one native move was delivered")
  assert.equal(calls, 0, "native placement does not invoke a model")
  await put(legacy.key, "USER-CHANGED-LEGACY")
  await host.updateInstruction(initial)
  await host.prompt({
    sessionID,
    id: `msg_${crypto.randomUUID().replaceAll("-", "")}`,
    directory,
    attemptID,
    text: "Read probe.txt, then finish.",
  })
  await Effect.runPromise(sdk.experimental.session.wait({ sessionID: Session.ID.make(sessionID) }))
  assert.equal(calls, 2)
  if (lateError) throw lateError
  assert.ok(requests[0]!.includes("INITIAL-SCOPE"), requests[0]!.slice(0, 4000))
  assert.ok(requests[1]!.includes("LATE-NARROW"), requests[1]!.slice(0, 4000))
  assert.ok(requests[1]!.includes("USER-ENTRY"), "unproven user entry must survive")
  console.log(
    "PASS native initial entry, late boundary, proven legacy cleanup and lost acknowledgement",
  )
} finally {
  await Effect.runPromise(Scope.close(scope, Exit.void))
  repository.close()
}

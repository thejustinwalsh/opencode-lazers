// Run after installing the pinned @opencode/sdk dev dependency:
// bun src/planning/host.native.probe.mjs
// Isolated embedded native host; no listener, live database, network or inference.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"

const root = mkdtempSync(join(tmpdir(), "lazers-planning-native-stop-"))
for (const path of ["work", "config", "data", "cache"]) mkdirSync(join(root, path))
process.env.XDG_DATA_HOME = join(root, "data")
process.env.XDG_CACHE_HOME = join(root, "cache")
const calls = []
const held = new Map()
const blocked = []
const response = () =>
  new Response(
    [
      {
        choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: null }],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ]
      .map(
        (chunk) =>
          `data: ${JSON.stringify({ id: "probe", object: "chat.completion.chunk", created: 1, model: "m", ...chunk })}\n\n`,
      )
      .join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  )
globalThis.fetch = Object.assign(
  async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init)
    if (!request.url.startsWith("https://provider.example/")) {
      blocked.push(request.url)
      throw new Error("Network disabled in native stop probe")
    }
    const body = await request.text()
    assert.equal(body.includes("MUST-NEVER-RUN"), false)
    assert.equal(body.includes("MUST-NEVER-REPLAY"), false)
    const marker = body.includes("FOREIGN-TAKEN")
      ? "FOREIGN-TAKEN"
      : body.includes("FOREIGN-UNTAKEN")
        ? "FOREIGN-UNTAKEN"
        : "NATIVE-CHILD-REPORT"
    calls.push(marker)
    if (marker === "NATIVE-CHILD-REPORT") return response()
    return new Promise((resolve, reject) => {
      held.set(marker, () => resolve(response()))
      request.signal.addEventListener("abort", () => reject(new Error("Probe turn interrupted")), {
        once: true,
      })
    })
  },
  { preconnect() {} },
)

const { Effect, Layer, Scope, Exit } = await import("effect")
const { EmbeddedHost } = await import(
  new URL("./internal/host.js", import.meta.resolve("@opencode/sdk"))
)
const { SessionRestart } = await import("@opencode/core/session/execution/restart")
const { OpenCode } = await import("@opencode/client")
const { planningHost } = await import("./host.ts")
const until = async (condition) => {
  for (let attempt = 0; attempt < 1000; attempt++) {
    if (await condition()) return
    await Bun.sleep(5)
  }
  throw new Error("Native fixture did not reach the asserted observation")
}
const scope = Effect.runSync(Scope.make())
let ctx
let db
let embedded
try {
  embedded = await Effect.runPromise(
    EmbeddedHost.create(
      {
        plugins: [
          {
            id: "planning-stop-probe",
            effect: (context) =>
              Effect.sync(() => {
                ctx ??= context
              }),
          },
        ],
        database: { path: join(root, "native.sqlite") },
        models: { fetch: false },
        fs: { filewatcher: false },
        config: {
          directory: join(root, "config"),
          project: false,
          content: JSON.stringify({
            model: "custom/m",
            providers: {
              custom: {
                package: "aisdk:@ai-sdk/openai-compatible",
                settings: { baseURL: "https://provider.example/v1", apiKey: "fixture" },
                models: { m: {} },
              },
            },
          }),
        },
      },
      {
        overrides: [
          SessionRestart.node.replace(
            Layer.succeed(
              SessionRestart.Service,
              SessionRestart.Service.of({ resumeSuspendedSessions: Effect.void }),
            ),
          ),
        ],
      },
    ).pipe(Effect.provideService(Scope.Scope, scope)),
  )
  const client = OpenCode.make({
    baseUrl: "http://embedded.local",
    fetch: (input, init) =>
      embedded.fetch(input instanceof Request ? input : new Request(input, init)),
  })
  const directory = join(root, "work")
  await client.location.get({ location: { directory } })
  await until(() => ctx)
  const adapter = planningHost(ctx, client, { connected: (operation) => operation(client) })
  db = new Database(join(root, "native.sqlite"))
  const claim = (id) =>
    db.query("SELECT time_suspended AS claim FROM session_v2 WHERE id=?").get(id)?.claim
  const cutOff = (id) => {
    const now = Date.now()
    // Crash fixture: native's write-ahead claim exists but no local coordinator is running.
    db.run("UPDATE session_v2 SET time_suspended=?,time_busy=?,time_idle=NULL WHERE id=?", [
      now,
      now,
      id,
    ])
  }
  const create = async (parentID) =>
    (
      await client.session.create({
        ...(parentID ? { parentID } : { location: { directory } }),
        title: "planning stop probe",
      })
    ).id
  const active = async (id) => Object.hasOwn(await client.session.active(), id)
  const promptID = () => "msg_" + crypto.randomUUID().replaceAll("-", "")
  const drained = async (id, messageID) => {
    await until(async () => claim(id) == null && !(await active(id)))
    assert.equal(await adapter.stop(id, messageID), true)
  }

  // Withdrawn, untaken input: historical idle children permit a control-only drain.
  const untaken = await create()
  const idleChild = await create(untaken)
  const untakenInput = promptID()
  await client.session.prompt({
    sessionID: untaken,
    id: untakenInput,
    text: "MUST-NEVER-RUN",
    resume: false,
  })
  cutOff(untaken)
  assert.equal(await adapter.stop(untaken, untakenInput), false)
  await drained(untaken, untakenInput)
  assert.equal(
    (await client.session.inbox.list({ sessionID: untaken })).some(
      (entry) => entry.id === untakenInput,
    ),
    false,
  )
  assert.equal((await client.session.get({ sessionID: idleChild })).location.directory, directory)
  assert.equal(calls.length, 0)

  // Taken input: native replay reconciles this exact message and wakes an empty drain.
  const taken = await create()
  const takenInput = promptID()
  const now = Date.now()
  db.run(
    "INSERT INTO session_message (id,session_id,type,seq,time_created,time_updated,data) VALUES (?,?,'user',0,?,?,?)",
    [
      takenInput,
      taken,
      now,
      now,
      JSON.stringify({ text: "MUST-NEVER-REPLAY", time: { created: now } }),
    ],
  )
  const foreignTaken = await create(taken)
  await client.session.prompt({ sessionID: foreignTaken, text: "FOREIGN-TAKEN" })
  await until(async () => calls.includes("FOREIGN-TAKEN") && (await active(foreignTaken)))
  cutOff(taken)
  assert.equal(await adapter.stop(taken, takenInput), false)
  await drained(taken, takenInput)
  assert.equal(await active(foreignTaken), true)
  assert.equal(
    (await client.session.get({ sessionID: foreignTaken })).location.directory,
    directory,
  )
  assert.equal((await client.session.inbox.list({ sessionID: foreignTaken })).length, 0)
  assert.deepEqual(calls, ["FOREIGN-TAKEN"])
  assert.equal(
    db
      .query("SELECT count(*) AS n FROM session_message WHERE session_id=? AND type='user'")
      .get(taken).n,
    1,
  )
  assert.equal(
    db
      .query("SELECT count(*) AS n FROM session_message WHERE session_id=? AND type='assistant'")
      .get(taken).n,
    0,
  )

  // Untaken input cannot be replayed; an active descendant is preserved until it finishes.
  const waiting = await create()
  const waitingInput = promptID()
  await client.session.prompt({
    sessionID: waiting,
    id: waitingInput,
    text: "MUST-NEVER-RUN",
    resume: false,
  })
  const foreignUntaken = await create(waiting)
  await client.session.prompt({ sessionID: foreignUntaken, text: "FOREIGN-UNTAKEN" })
  await until(async () => calls.includes("FOREIGN-UNTAKEN") && (await active(foreignUntaken)))
  cutOff(waiting)
  assert.equal(await adapter.stop(waiting, waitingInput), false)
  assert.notEqual(claim(waiting), null)
  assert.equal(await active(foreignUntaken), true)
  assert.equal((await client.session.inbox.list({ sessionID: waiting })).length, 0)
  assert.equal((await client.session.inbox.list({ sessionID: foreignUntaken })).length, 0)
  held.get("FOREIGN-UNTAKEN")()
  await until(async () => !(await active(foreignUntaken)))
  await adapter.stop(waiting, waitingInput)
  await drained(waiting, waitingInput)
  // Native child completion may itself supply a later synthetic input to the parent.
  // That new input belongs to the foreign work and must complete without review interruption.
  assert.deepEqual(calls, ["FOREIGN-TAKEN", "FOREIGN-UNTAKEN", "NATIVE-CHILD-REPORT"])
  held.get("FOREIGN-TAKEN")()
  await until(async () => !(await active(foreignTaken)))
  console.log(
    JSON.stringify({
      untakenClaimDrainedWithIdleChild: true,
      takenClaimDrainedWithoutNewTurn: true,
      foreignWorkersPreserved: true,
      automaticRetryAfterForeignCompletion: true,
      cancelledPromptModelCalls: 0,
      scriptedForeignAndReportCalls: calls.length,
      blockedDiscoveryRequests: blocked.length,
    }),
  )
} finally {
  await embedded?.close()
  await Effect.runPromise(Scope.close(scope, Exit.void))
  db?.close()
  rmSync(root, { recursive: true, force: true })
}

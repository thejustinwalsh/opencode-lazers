/**
 * One process of an embedded OpenCode: no listener, no network, a scripted model, and the engine,
 * host adapter, store and Stop hook the product registers. `native.test.ts` runs several in turn
 * over one database, so a killed process is followed by a real restart.
 *
 * bun native.fixture.ts <root> <step> <script>
 */
import { Database } from "bun:sqlite"
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { OpenCode, type OpenCodeClient } from "@opencode/client"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, Layer, Scope, Stream } from "effect"
// The SDK exports no in-process server; the host it builds one from is internal to the pinned version.
import { EmbeddedHost } from "../../node_modules/@opencode/sdk/dist/internal/host.js"
import { installIntegrationReviewSchema } from "../runner/integration-review/schema.ts"
import { nativeHost, type NativeInboxClient } from "../runner/native.ts"
import { sharedScheduler } from "../runner/scheduler-coordinator.ts"
import { RunnerStore } from "../runner/store.ts"
import { TaskRepository } from "../storage.ts"
import { registerAutomataAgent } from "./agent.ts"
import { config } from "./automata.fixture.ts"
import { EVENTS } from "./core.ts"
import { AutomataEngine } from "./engine.ts"
import { automataHost, type AutomataHost } from "./host.ts"
import { delegatedSessions } from "./ownership.ts"
import { installAutomataSchema } from "./schema.ts"
import { registerStoppedTurns } from "./stopped-turns.ts"
import { AutomataStore } from "./store.ts"

const [root, step, script] = process.argv.slice(2) as [string, string, string]
const callLog = join(root, "calls")
const project = join(root, "project")
const nested = join(project, "nested")
for (const directory of [project, nested, join(root, "config"), join(root, "data")])
  mkdirSync(directory, { recursive: true })
writeFileSync(join(nested, "AGENTS.md"), "Nested rules.")
writeFileSync(join(nested, "x.txt"), "x")

// The model

type Body = { messages: { role: string; content?: unknown }[] }
const sse = (parts: [object, string?][]) =>
  new Response(
    parts
      .map(
        ([delta, finish]) =>
          `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish ?? null }] })}\n\n`,
      )
      .join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  )
const say = (content: string, finish = "stop") =>
  sse([[{ role: "assistant", content }], [{}, finish]])
const call = (name: string, input: object) =>
  sse([
    [
      {
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: `call_${crypto.randomUUID()}`,
            type: "function",
            function: { name, arguments: JSON.stringify(input) },
          },
        ],
      },
    ],
    [{}, "tool_calls"],
  ])
const hang = () => new Promise<Response>(() => {})
const crashing = step === "crash" || step === "child-late-input"
const go = join(root, "go")
const until = async (done: () => boolean | Promise<boolean>) => {
  while (!(await done())) await Bun.sleep(10)
}
async function model(body: Body): Promise<Response> {
  const text = JSON.stringify(body.messages)
  const who = text.includes("A-PERSON")
    ? "person"
    : text.includes("HELPER-TASK")
      ? "helper"
      : text.includes("CHILD-TASK") && !text.includes("RUN-TASK")
        ? "child"
        : "run"
  appendFileSync(callLog, `${step} ${who}\n`)
  const tool = body.messages.some((message) => message.role === "tool")
  if (step.startsWith("followup")) {
    if (who === "person") return say("ANSWERED")
    if (who === "child")
      return text.includes("SECOND") && step.startsWith("followup-child")
        ? hang()
        : say(text.includes("SECOND") ? "RESULT-TWO" : "RESULT-ONE")
    if (!tool) return subagent()
    if (text.includes("RESULT-TWO")) return hang()
    if (text.includes("RESULT-ONE")) {
      if (text.includes("SECOND")) return say("waiting two")
      const childID = /ses_[A-Za-z0-9]+/.exec(
        JSON.stringify(body.messages.filter((message) => message.role === "tool")),
      )![0]
      return call("subagent", {
        agent: "general",
        description: "Again",
        prompt: "CHILD-TASK SECOND",
        sessionID: childID,
        background: true,
      })
    }
    return say("interim")
  }
  if (who === "person") return say("ANSWERED")
  if (who === "helper") {
    await until(() => existsSync(join(root, "helper-go")))
    return say("HELPER-RESULT")
  }
  if (step.startsWith("later-helpers"))
    return text.includes("HELPER-RESULT") ? say("FOREIGN-RESULT") : hang()
  switch (script) {
    case "turn":
      return crashing || step === "person-during-stop" ? hang() : say("RESUMED")
    case "instruction":
    case "output-limit":
      if (text.includes("Continue") || tool) return hang()
      await until(() => existsSync(go))
      return script === "instruction"
        ? call("read", { path: join(nested, "x.txt") })
        : say("cut", "length")
    case "shell":
      if (!tool)
        return call("shell", {
          command:
            step === "runner-jobs"
              ? `while [ ! -f '${go}' ]; do sleep 0.05; done; echo SHELL-DONE`
              : "sleep 1; echo SHELL-DONE",
          background: true,
        })
      return /SHELL-DONE\\+n|cancelled/i.test(JSON.stringify(body.messages.at(-1)))
        ? say("FINAL")
        : say("interim")
    case "worker":
      if (who === "child") {
        await until(() => existsSync(go))
        return say("CHILD-RESULT")
      }
      return tool ? hang() : subagent()
    default:
      if (who === "child") {
        if (crashing) return hang()
        await Bun.sleep(300)
        return say("CHILD-RESULT")
      }
      if (!tool) return subagent()
      return text.includes("CHILD-RESULT") ? say("FINAL") : say("interim")
  }
}
const subagent = () =>
  call("subagent", {
    agent: "general",
    description: "Look",
    prompt: "CHILD-TASK",
    background: true,
  })
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input)
    if (!url.startsWith("https://provider.example/")) throw new Error(`No network: ${url}`)
    const body = input instanceof Request ? await input.text() : String(init?.body)
    return model(JSON.parse(body) as Body)
  },
  { preconnect() {} },
)

// OpenCode and LAZERS

const repository = new TaskRepository(join(root, "data", "tasks.sqlite"), project)
new RunnerStore(repository)
repository.atomic(installIntegrationReviewSchema)
installAutomataSchema(repository)
const store = new AutomataStore(repository)
let ctx: Plugin.Context | undefined
let clientReady: () => void
const ready = new Promise<void>((resolve) => {
  clientReady = resolve
})
const plugin = {
  id: "lazers",
  effect: (context: Plugin.Context) =>
    Effect.gen(function* () {
      ctx ??= context
      yield* registerAutomataAgent(context)
      if (step === "compacted-stop" || step === "hook-stop-refused")
        yield* context.session.hook("context", () =>
          Effect.promise(async () => {
            writeFileSync(join(root, "selected"), "")
            await until(() => existsSync(go))
          }),
        )
      // Alone, the engine's own reading of the conversation has to end the turn.
      if (step !== "unreachable")
        yield* registerStoppedTurns(
          step === "hook-stop-refused"
            ? {
                session: {
                  ...context.session,
                  interrupt: () => Effect.fail(new Error("Native stop refused")),
                },
              }
            : context,
          repository,
          {
            message: {
              list: async (input) => {
                await ready
                return client.message.list(input)
              },
            },
          },
        )
    }),
}
const scope = Effect.runSync(Scope.make())
// A Stop that lands before OpenCode's own restart sweep reaches the session.
const beforeSweep = step === "stop" || step === "stop-killed"
const embedded = await Effect.runPromise(
  EmbeddedHost.create(
    {
      plugins: [plugin as never],
      database: { path: join(root, "opencode.db") },
      models: { fetch: false },
      fs: { filewatcher: false },
      config: {
        directory: join(root, "config"),
        project: false,
        content: JSON.stringify({
          model: "custom/m",
          commands: { helpme: { template: "HELPER-TASK", agent: "general", subagent: true } },
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
          providers: {
            custom: {
              package: "aisdk:@ai-sdk/openai-compatible",
              settings: { baseURL: "https://provider.example/v1", apiKey: "k" },
              models: { m: {} },
            },
          },
        }),
      },
    } as never,
    beforeSweep
      ? {
          overrides: [
            SessionRestart.node.replace(
              Layer.succeed(
                SessionRestart.Service,
                SessionRestart.Service.of({ resumeSuspendedSessions: Effect.void }),
              ),
            ),
          ],
        }
      : {},
  ).pipe(Effect.provideService(Scope.Scope, scope)),
)
const client: OpenCodeClient = OpenCode.make({
  baseUrl: "http://embedded.local",
  fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
    embedded.fetch(input instanceof Request ? input : new Request(input, init))) as typeof fetch,
})
clientReady!()
const boot = async () => {
  await client.location.get({ location: { directory: project } })
  await until(() => ctx !== undefined)
}
const engineOf = (change: (host: AutomataHost) => Partial<AutomataHost> = () => ({})) => {
  const native = automataHost(
    ctx!,
    {
      connected: (operation) => operation(client as unknown as NativeInboxClient),
      retireWorktreeLocation: async () => "evicted",
    },
    client,
    delegatedSessions(repository),
  )
  const engine = new AutomataEngine({
    store,
    host: { ...native, ...change(native) },
    now: Date.now,
    projectDirectory: project,
    root: join(root, "data", "automata"),
    title: (value) => value.name,
    task: () => undefined,
  })
  const registration = sharedScheduler.register("native", {
    intervalMs: 300_000,
    run: () => engine.tick(),
    onError: (error) => console.error(error),
  })
  Effect.runFork(
    ctx!.event
      .subscribe({ types: EVENTS })
      .pipe(Stream.runForEach(() => Effect.sync(() => registration.request()))),
  )
  registration.request()
  return { engine, tick: () => registration.request() }
}
const run = () =>
  store.run(
    repository.read((db) =>
      db.query<{ id: string }, []>("SELECT id FROM automata_runs ORDER BY seq DESC LIMIT 1").get(),
    )!.id,
  )!
const start = async (engine: AutomataEngine) => {
  const id = crypto.randomUUID()
  const now = Date.now()
  store.save({
    id,
    projectID: "prj",
    expectedRevision: 0,
    now,
    config: config({ prompt: "RUN-TASK", model: { providerID: "custom", id: "m" } }),
  })
  store.claimManual({ id, requestID: crypto.randomUUID(), now })
  await engine.tick()
}
const calls = (who?: string) =>
  (existsSync(callLog) ? readFileSync(callLog, "utf8").trim().split("\n") : []).filter(
    (line) => line.startsWith(`${step} `) && (!who || line.endsWith(` ${who}`)),
  ).length
const claimed = () => {
  const db = new Database(join(root, "opencode.db"), { readonly: true })
  const row = db
    .query<{ held: number | null }, [string]>(
      "SELECT time_suspended AS held FROM session_v2 WHERE id=?",
    )
    .get(run().session_id)
  db.close()
  return row?.held != null
}
const ended = () => ["succeeded", "failed", "cancelled"].includes(run().state)
const report = (facts: object) =>
  console.log(
    JSON.stringify({
      state: run().state,
      result: run().result,
      claimed: claimed(),
      run: calls("run"),
      child: calls("child"),
      person: calls("person"),
      ...facts,
    }),
  )
const finish = (facts: object = {}) => {
  report(facts)
  process.exit(0)
}
const crash = (facts: object = {}) => {
  report(facts)
  process.kill(process.pid, "SIGKILL")
}
const person = (delivery: "steer" | "queue" = "steer") =>
  client.session.prompt({ sessionID: run().session_id, text: "A-PERSON writes", delivery })
const activeChildren = async () =>
  Object.keys(await client.session.active()).filter((id) => id !== run().session_id)

if (step === "late") {
  // LAZERS does nothing until OpenCode has resumed what it will: only the hook can end a turn.
  await Bun.sleep(1500)
  report({ phase: "swept" })
}
await boot()
switch (step) {
  case "followup-child":
  case "followup-root":
  case "followup-child-person": {
    const { engine } = engineOf()
    await start(engine)
    const sessionID = run().session_id
    if (step.startsWith("followup-child")) await until(() => calls("child") > 1)
    else
      await until(
        async () =>
          JSON.stringify((await client.message.list({ sessionID, limit: 50 })).data).includes(
            "RESULT-TWO",
          ) && Object.hasOwn(await client.session.active(), sessionID),
      )
    const [child] = (await client.session.list({ parentID: sessionID })).data
    await engine.stop(run().id)
    await until(ended)
    await until(() => !claimed())
    const afterStop = Object.keys(await client.session.active())
    if (step === "followup-child-person") {
      await client.session.prompt({ sessionID: child!.id, text: "A-PERSON continues the child" })
      await until(() => calls("person") > 0)
      await until(
        async () => (await client.session.get({ sessionID: child!.id })).outcome === "succeeded",
      )
    }
    finish({
      afterStop,
      prompts: (await client.message.list({ sessionID: child!.id, type: "user" })).data.length,
      childOutcome: (await client.session.get({ sessionID: child!.id })).outcome,
    })
    break
  }

  case "later-helpers-cancelled-direct":
  case "later-helpers-cancelled-command":
  case "later-helpers-stopping-direct":
  case "later-helpers-stopping-command": {
    let reachable = !step.includes("-stopping-")
    const { engine } = engineOf((native) => ({
      interrupt: async (id, resume) => {
        if (!reachable && id === run().session_id) throw new Error("unreachable")
        return native.interrupt(id, resume)
      },
    }))
    await start(engine)
    await until(() => calls("run") > 0)
    await engine.stop(run().id)
    if (reachable) await until(ended)
    const stoppedState = run().state
    const known = new Set(
      (await client.session.list({ parentID: run().session_id })).data.map((child) => child.id),
    )
    if (step.endsWith("-command"))
      await client.session.command({
        sessionID: run().session_id,
        name: "helpme",
        text: "",
      })
    else {
      const child = await client.session.create({
        parentID: run().session_id,
        title: "A person's child",
        agent: "general",
        model: { providerID: "custom", id: "m" },
      })
      await client.session.prompt({ sessionID: child.id, text: "HELPER-TASK" })
    }
    await until(() => calls("helper") > 0)
    const child = (await client.session.list({ parentID: run().session_id })).data.find(
      (child) => !known.has(child.id),
    )!
    // Force the same current-input check in halt while the foreign helper is still running.
    await engine.tick()
    const survived = Object.hasOwn(await client.session.active(), child.id)
    writeFileSync(join(root, "helper-go"), "")
    await until(
      async () => (await client.session.get({ sessionID: child.id })).outcome !== undefined,
    )
    reachable = true
    await engine.tick()
    await until(ended)
    finish({
      stoppedState,
      survived,
      helper: calls("helper"),
      childOutcome: (await client.session.get({ sessionID: child.id })).outcome,
    })
    break
  }

  case "child-late-input": {
    const { engine } = engineOf(() => ({
      interrupt: async () => {
        throw new Error("unreachable")
      },
    }))
    await start(engine)
    await until(() => calls("run") > 0)
    const child = await client.session.create({
      parentID: run().session_id,
      title: "Original native child",
    })
    const inputID = "msg_native_child_original"
    await client.session.prompt({
      sessionID: child.id,
      id: inputID,
      text: "CHILD-TASK",
      resume: false,
    })
    await engine.stop(run().id)
    await Bun.sleep(10)
    await client.session.prompt({ sessionID: child.id, id: inputID, text: "CHILD-TASK" })
    await until(
      async () =>
        calls("child") > 0 ||
        (await client.session.get({ sessionID: child.id })).outcome === "interrupted",
    )
    const taken = await client.session.message.get({ sessionID: child.id, messageID: inputID })
    finish({
      childOutcome: (await client.session.get({ sessionID: child.id })).outcome,
      assignedAfterStop: taken.time.created >= run().stopped_at!,
    })
    break
  }
  case "compacted-stop":
  case "hook-stop-refused": {
    const { engine } = engineOf(() => ({
      interrupt: async () => {
        throw new Error("unreachable")
      },
    }))
    await start(engine)
    await until(() => existsSync(join(root, "selected")))
    await engine.stop(run().id)
    if (step === "compacted-stop") {
      const db = new Database(join(root, "opencode.db"))
      const at = Date.now()
      db.run(
        "INSERT INTO session_message(id,session_id,type,seq,time_created,time_updated,data) VALUES(?,?,'compaction',(SELECT coalesce(max(seq),-1)+1 FROM session_message WHERE session_id=?),?,?,?)",
        [
          "msg_native_compacted",
          run().session_id,
          run().session_id,
          at,
          at,
          JSON.stringify({
            status: "completed",
            reason: "manual",
            summary: "Only original RUN-TASK; no new input",
            time: { created: at },
          }),
        ],
      )
      // The fixture marker occupies a native message sequence; subsequent real publications
      // must retain the same event/message ordering invariant.
      db.run(
        "UPDATE event_sequence SET seq=max(seq,(SELECT max(seq) FROM session_message WHERE session_id=?)) WHERE aggregate_id=?",
        [run().session_id, run().session_id],
      )
      db.close()
    }
    writeFileSync(go, "")
    await until(() => !claimed())
    await engine.tick()
    await until(ended)
    finish({ outcome: (await client.session.get({ sessionID: run().session_id })).outcome })
    break
  }

  case "crash": {
    const { engine, tick } = engineOf()
    await start(engine)
    await until(() =>
      script === "subagent"
        ? calls("child") > 0
        : script === "shell"
          ? run().attention !== null
          : calls("run") > 0,
    )
    tick()
    crash()
    break
  }
  case "stop": {
    const { engine } = engineOf()
    const before = claimed()
    await engine.stop(run().id)
    // A job OpenCode has not recovered yet cannot be cancelled: the run then stays stopping.
    if (script === "turn") await until(ended)
    else await Bun.sleep(500)
    crash({ before })
    break
  }
  case "stop-killed": {
    // Every native write of the stop kills the process before it happens.
    const die = async () => {
      crash()
      await hang()
    }
    const { engine } = engineOf(() => ({ prompt: die, move: die, interrupt: die, cancelJob: die }))
    await engine.stop(run().id)
    break
  }
  case "late":
  case "restart": {
    engineOf()
    await until(ended)
    // Long enough for a turn the host resumes to reach the model.
    await Bun.sleep(700)
    const own = { run: calls("run"), child: calls("child") }
    if (run().state === "succeeded") finish(own)
    await person()
    await until(() => calls("person") > 0)
    await until(() => !claimed())
    finish(own)
    break
  }
  case "runner-jobs": {
    const { engine } = engineOf()
    await start(engine)
    const sessionID = run().session_id
    await until(
      async () =>
        (await client.session.get({ sessionID })).outcome === "succeeded" &&
        (await client.experimental.job.list({ sessionID })).length > 0,
    )
    const runner = nativeHost(ctx!, repository, {
      discover: async () => ({ url: "https://embedded.localhost", auth: undefined }),
      make: () => client as unknown as NativeInboxClient,
      processID: () => process.pid,
    })
    const before = await runner.session(sessionID)
    writeFileSync(go, "release job")
    await until(ended)
    const after = await runner.session(sessionID)
    finish({
      before: { pendingJobs: before?.pendingJobs, outcome: before?.outcome ?? null },
      after: { pendingJobs: after?.pendingJobs, outcome: after?.outcome },
      result: run().result,
    })
    break
  }
  case "natural": {
    const { engine } = engineOf()
    const results: (string | null)[] = []
    for (let i = 0; i < 4; i++) {
      await start(engine)
      await until(ended)
      results.push(run().result)
    }
    finish({ results })
    break
  }
  case "unreachable":
  case "unreachable-hook": {
    // The interrupt does not land; the run's own turn then takes what OpenCode writes inside it.
    let reachable = false
    let interrupts = 0
    const { engine } = engineOf((native) => ({
      interrupt: async (id, resume) => {
        if (!reachable) throw new Error("unreachable")
        interrupts++
        await native.interrupt(id, resume)
      },
    }))
    await start(engine)
    await until(() => calls("run") > 0)
    await engine.stop(run().id)
    writeFileSync(go, "")
    if (step === "unreachable") await until(() => calls("run") > 1)
    else await until(() => !claimed())
    reachable = true
    await engine.tick()
    await until(ended)
    finish({
      interrupts,
      busy: Object.hasOwn(await client.session.active(), run().session_id),
      synthetics: (await client.message.list({ sessionID: run().session_id, limit: 50 })).data
        .filter((message) => message.type === "synthetic")
        .map((message) => message.metadata?.source ?? Object.keys(message.metadata ?? {})[0]),
    })
    break
  }
  case "person-during-stop": {
    for (const delivery of ["steer", "queue"] as const) {
      let sent = false
      const { engine } = engineOf((native) => ({
        // After the stop read the session, before the turn is gone.
        interrupt: async (id, resume) => {
          if (!sent) await person(delivery)
          sent = true
          await native.interrupt(id, resume)
        },
      }))
      await start(engine)
      const before = calls("person")
      await until(() => calls("run") > (delivery === "steer" ? 0 : 1))
      await engine.stop(run().id)
      await until(() => ended() && calls("person") > before)
    }
    finish()
    break
  }
  case "worker": {
    // A session another LAZERS authority delegated, with the run's session as its native parent.
    const { engine } = engineOf()
    await start(engine)
    await until(() => calls("child") > 0)
    const [worker] = await activeChildren()
    repository.atomic((db) =>
      db
        .query(
          "INSERT INTO planning_runs(id,review_id,agent,attempt,session_id,state,started_at) VALUES('p','r','critic',1,?,'running',1)",
        )
        .run(worker!),
    )
    await engine.stop(run().id)
    await until(ended)
    const survived = (await activeChildren()).includes(worker!)
    writeFileSync(go, "")
    await until(async () => !(await activeChildren()).includes(worker!))
    const session = await client.session.get({ sessionID: worker! })
    finish({ survived, outcome: session.outcome })
  }
}

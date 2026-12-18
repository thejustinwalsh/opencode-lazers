import { createInterface } from "node:readline"
import {
  cleanup,
  drive,
  fixture,
  reopenRuntime,
  integrateTaskSource,
} from "../../src/runner/runtime.fixture.ts"
import type { CommandInput } from "../../src/runner/schema.ts"

// A disposable real runtime, SQLite repository, git worktree and controlled native host.
// Bombadil chooses public controls and external observations; it never writes lifecycle state.
type Mode = "shared" | "isolated" | "dependent"
let f: ReturnType<typeof fixture>
let runtime: typeof f.runtime
let mode: Mode = "isolated"
let sequence = 0
let lostPrompt = false
let requested = false
let paused = false
let lastCommand = "start"
let noNewWhilePaused = true
let requestIDs = new Map<string, string>()

async function dispose() {
  for (const close of cleanup.splice(0)) await close()
}

async function reset(next: Mode) {
  await dispose()
  mode = next
  f = fixture({
    shared: mode === "shared",
    independent: mode !== "dependent",
    delayed: true,
    commit: true,
    configureGitIdentity: true,
  })
  runtime = f.runtime
  requested = false
  paused = false
  lostPrompt = false
  noNewWhilePaused = true
  requestIDs = new Map()
  const original = f.host.prompt
  f.host.prompt = async (input) => {
    await original(input)
    if (lostPrompt) {
      lostPrompt = false
      throw new Error("Lost native prompt acknowledgement")
    }
  }
}

const planID = () => f.receipt.planID
const state = () => runtime.store.plan(planID())?.state ?? "missing"
const attempts = () => runtime.store.attempts(planID())
const live = () =>
  attempts().filter((attempt) => ["preparing", "running", "verifying"].includes(attempt.state))
const promptCount = () => f.events.filter((event) => event.startsWith("prompt:")).length

async function control(action: CommandInput["action"], replay = false) {
  const request = replay ? requestIDs.get(action) : `${action}-${++sequence}`
  if (!request) return
  const response = await runtime.command(
    {
      requestID: request,
      planID: planID(),
      action,
      ...(action === "pause" ? { reason: "Property probe" } : {}),
    },
    "owner",
  )
  requestIDs.set(action, request)
  return response
}

async function tick() {
  const before = attempts().length
  await drive(runtime, 1)
  if (paused && attempts().length !== before) noNewWhilePaused = false
}

async function complete() {
  for (const attempt of live()) {
    const worker = f.sessions.get(attempt.session_id)
    if (worker?.busy) f.completeWorker(attempt.session_id)
  }
  await tick()
}

async function landPrerequisite() {
  if (mode !== "dependent") return
  const node = runtime.store.nodes(planID())[0]
  if (
    node?.state === "accepted" &&
    node.artifact &&
    !runtime.store.latestTransition(planID(), node.task_id, "TASK_INTEGRATION_RECORDED")
  ) {
    // Simulate the user/Architect providing the external decision required by this local plan.
    await integrateTaskSource(f, planID(), node.task_id, runtime)
  }
}

async function drain() {
  // Bounded liveness check with stable host and sufficient capacity. No direct SQL updates.
  if (!requested || paused || !["running", "blocked"].includes(state())) return
  for (let n = 0; n < 16 && ["running", "blocked"].includes(state()); n++) {
    await complete()
    await landPrerequisite()
  }
  if (state() !== "accepted")
    throw new Error(
      `Unpaused healthy plan did not converge: ${state()} ${runtime.store.plan(planID())?.reason ?? ""}`,
    )
}

async function execute(command: string) {
  lastCommand = command
  if (command === "shared" || command === "isolated" || command === "dependent")
    return reset(command)
  if (command === "run" && state() === "draft") {
    await control("run")
    requested = true
  } else if (command === "replay") await control("run", true)
  else if (command === "pause" && state() === "running" && !paused) {
    await control("pause")
    paused = true
  } else if (command === "unpause" && paused) {
    await control("unpause")
    paused = false
  } else if (command === "restart") {
    await runtime.stop()
    runtime = reopenRuntime(f).runtime
  } else if (command === "lose" && ["draft", "running"].includes(state())) lostPrompt = true
  else if (command === "tick") await tick()
  else if (command === "complete") await complete()
  else if (command === "land") await landPrerequisite()
  else if (command === "drain") await drain()
  else if (command === "cancel" && ["draft", "running", "blocked"].includes(state())) {
    await control("cancel")
    paused = false
  }
}

function screen() {
  const all = attempts(),
    nodes = runtime.store.nodes(planID()),
    active = live()
  const prompts = f.events.filter((event) => event.startsWith("prompt:"))
  const creates = f.events.filter((event) => event.startsWith("create:"))
  const bound = active.every((attempt) => {
    const worker = f.sessions.get(attempt.session_id)
    return (
      (!worker && attempt.state === "preparing") ||
      (worker?.metadata?.lazersAttemptID === attempt.id && worker.directory === attempt.workspace)
    )
  })
  const prerequisite =
    mode !== "dependent" ||
    !all.some((a) => a.task_id === nodes[1]?.task_id) ||
    !!runtime.store.latestTransition(planID(), nodes[0]!.task_id, "TASK_INTEGRATION_RECORDED")
  process.stdout.write(
    "\x1b[2J\x1b[H" +
      [
        `MODE ${mode} PLAN ${state()} PAUSED ${Number(paused)} REQUESTED ${Number(requested)}`,
        `ATTEMPTS ${all.length} ACTIVE ${active.length} PROMPTS ${promptCount()}`,
        `DUP_PROMPTS ${prompts.length - new Set(prompts).size} DUP_CREATES ${creates.length - new Set(creates).size}`,
        `DUP_TASKS ${active.length - new Set(active.map((a) => a.task_id)).size} DUP_SESSIONS ${active.length - new Set(active.map((a) => a.session_id)).size}`,
        `BOUND ${Number(bound)} PREREQUISITE ${Number(prerequisite)} PAUSE_SAFE ${Number(noNewWhilePaused)}`,
        `ACCEPTED ${nodes.filter((node) => node.state === "accepted").length} TOTAL ${nodes.length}`,
        `LAST ${lastCommand} STEP ${sequence}`,
        "READY",
      ].join("\n") +
      "\n",
  )
}

const lines = createInterface({ input: process.stdin, terminal: false })
const finish = async () => {
  lines.close()
  await dispose()
}
process.on("SIGTERM", () => {
  void finish().finally(() => process.exit(0))
})
process.on("SIGINT", () => {
  void finish().finally(() => process.exit(0))
})
try {
  await reset("isolated")
  screen()
  for await (const line of lines) {
    process.stdout.write("\x1b[2J\x1b[HBUSY\n")
    await execute(line.trim())
    screen()
  }
} catch (error) {
  console.log(`VIOLATION ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
} finally {
  await dispose()
}

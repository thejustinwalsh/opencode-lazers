import { afterEach, expect, test } from "bun:test"
import { getEventListeners } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { meterRepository } from "../runner/read-meter.fixture.ts"
import { TaskRepository } from "../storage.ts"
import type { PlanningAgentId } from "./contract.ts"
import { fieldHashes, PlanningBody, validateBody } from "./draft.ts"
import type { PlanningHost, PlanningObservation } from "./host.ts"
import { planningView } from "./read.ts"
import {
  PlanningReviews,
  reviewNoticeID,
  type AgentSelection,
  type PlanningReviewsDeps,
} from "./reviews.ts"
import { PlanningStore } from "./store.ts"
import { planningCompletionIsActive, validatePlanningCompletion } from "./reviews.ts"
import { submitRoleCompletion } from "../runner/role-completion.ts"
import { PLANNING_COMPLETION_TOOL } from "./register.ts"

const cleanup: (() => void)[] = []
afterEach(() => {
  while (cleanup.length) cleanup.pop()!()
})

type Behavior = "ok" | "malformed" | "truncated" | "hang" | "slow"
type Child = {
  agent: string
  promptedAt?: number
  nth: number
  interrupted?: boolean
}

const reply = (agent: string, ok = true) =>
  JSON.stringify({
    agent,
    status: "reviewed",
    checked: ["the write scope"],
    findings: ok
      ? [
          {
            id: "F1",
            severity: "major",
            confidence: "confirmed",
            target: { unit: "plan-link", field: "write-scope" },
            what: `${agent} found a problem`,
            failureScenario: "A worker edits the wrong file.",
            evidence: ["src/a.ts:1"],
            suggestion: "Fix the path.",
          },
        ]
      : [],
    questions: ok
      ? [
          {
            id: "Q1",
            question: "Which file?",
            why: "Changes the scope.",
            relatedFinding: "F1",
            weight: "changes-scope",
          },
        ]
      : [],
  })

function fixture(behavior: (agent: string, nth: number) => Behavior = () => "ok") {
  const root = mkdtempSync(join(tmpdir(), "lazers-reviews-"))
  const repository = new TaskRepository(join(root, "tasks.sqlite"), root)
  cleanup.push(() => {
    repository.close()
    rmSync(root, { recursive: true, force: true })
  })
  const store = new PlanningStore(repository)
  const clock = { t: 1_000 }
  const children = new Map<string, Child>()
  const created: string[] = []
  const interrupts: string[] = []
  const prompts: { sessionID: string; messageID: string; text: string }[] = []
  const counts = new Map<string, number>()
  let finished = false
  const host: PlanningHost = {
    async create(input) {
      created.push(input.id)
      if (children.has(input.id)) return "exists"
      const agent = input.agent.replace("lazers-planning-", "")
      const nth = (counts.get(agent) ?? 0) + 1
      counts.set(agent, nth)
      children.set(input.id, { agent, nth })
      return "created"
    },
    async prompt(input) {
      const child = children.get(input.sessionID)!
      child.promptedAt = clock.t
      child.interrupted = false
      prompts.push(input)
    },
    async observe(sessionID): Promise<PlanningObservation> {
      const child = children.get(sessionID)
      if (!child) return { found: false }
      if (child.promptedAt === undefined) return { found: true, updatedAt: 1 }
      const mode = behavior(child.agent, child.nth)
      const busyAt = child.promptedAt
      if (mode === "hang" || (mode === "slow" && !finished))
        return { found: true, updatedAt: busyAt, busyAt }
      if (child.interrupted)
        return { found: true, updatedAt: busyAt, busyAt, idleAt: busyAt, outcome: "interrupted" }
      return { found: true, updatedAt: busyAt, busyAt, idleAt: busyAt, outcome: "succeeded" }
    },
    async reply(sessionID) {
      const child = children.get(sessionID)!
      const mode = behavior(child.agent, child.nth)
      const text =
        mode === "malformed" ? '{"agent":"' + child.agent + '"' : reply(child.agent, true)
      return {
        text,
        finish: mode === "truncated" ? "length" : "stop",
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 0,
      }
    },
    async interrupt(sessionID) {
      interrupts.push(sessionID)
      const child = children.get(sessionID)
      if (child) child.interrupted = true
    },
    async stop(sessionID) {
      const child = children.get(sessionID)
      if (!child || child.interrupted) return true
      await this.interrupt(sessionID)
      return true
    },
  }
  const notices: { sessionID: string; id: string; text: string }[] = []
  const make = (
    notify: PlanningReviewsDeps["notify"] = async (sessionID, id, text) =>
      void notices.push({ sessionID, id, text }),
    options: { completion?: boolean } = {},
  ) =>
    new PlanningReviews({
      scope: { databasePath: repository.path, projectDirectory: repository.projectDirectory },
      store,
      host,
      now: () => clock.t,
      pollMs: 0,
      mapFor: async () => ({
        text: "Source files:\nsrc/a.ts: const a",
        hash: "maphash",
        tokens: 5,
        paths: new Set(["src/a.ts"]),
      }),
      notify,
      title: (agent, revision) => `${agent} r${revision}`,
      ...(options.completion
        ? { completion: { tool: () => PLANNING_COMPLETION_TOOL, failureLimit: () => 5 } }
        : {}),
    })
  const draft = (scope: string) =>
    PlanningBody.parse({
      title: "Plan",
      ask: "ask",
      plan: { objective: "o", verification: [], acceptance: [] },
      tasks: [{ draftID: "plan-link", proposal: { objective: "Do it.", writeScope: [scope] } }],
    })
  const append = (scope: string) => {
    const body = draft(scope)
    store.appendRevision("p1", undefined, body, validateBody(body), fieldHashes(body))
  }
  store.createPlanning({
    id: "p1",
    projectKey: "proj",
    projectDirectory: root,
    sessionId: "arch",
    title: "Plan",
    createdAt: 1,
    updatedAt: 1,
  })
  append("src/a.ts")
  append("src/a.ts")
  append("src/a.ts")
  const agents = (...ids: PlanningAgentId[]): AgentSelection[] =>
    ids.map((agent) => ({ agent, source: "all" }))
  const start = (reviews: PlanningReviews, ...ids: PlanningAgentId[]) =>
    reviews.start({
      planningID: "p1",
      stage: "review",
      agents: agents(...ids),
      parentSessionID: "arch",
      directory: root,
    })
  return {
    repository,
    host,
    store,
    clock,
    make,
    start,
    append,
    notices,
    interrupts,
    prompts,
    created,
    finish: () => (finished = true),
  }
}

test("host refusal returns actionable control, exposes starting reason and recovers the same child", async () => {
  const f = fixture()
  const create = f.host.create
  f.host.create = async () => {
    throw new Error("Agent configuration refused")
  }
  const reviews = f.make()
  const review = await f.start(reviews, "critic")
  const initial = f.store.runs(review.id)[0]!
  await expect(reviews.run(review.id)).rejects.toThrow("lz-plan-review")
  expect(f.store.runs(review.id)).toHaveLength(1)
  expect(f.store.run(initial.id)).toMatchObject({
    state: "starting",
    reason: "Agent configuration refused",
    sessionId: initial.sessionId,
  })
  expect(planningView(f.store, "proj", "p1")!.reviews[0]!.agents[0]).toMatchObject({
    status: "starting",
    reason: "Agent configuration refused",
  })
  f.host.create = create
  const result = await reviews.run(review.id)
  expect(result.agents[0]).toMatchObject({ status: "reviewed", attempts: 1 })
  expect(f.created).toEqual([initial.sessionId!])
  expect(f.store.run(initial.id)!.reason).toBeNull()
})

test("lost create and prompt acknowledgements reuse the recorded child and input", async () => {
  const f = fixture()
  const create = f.host.create
  f.host.create = async (input) => {
    await create(input)
    throw new Error("Create response lost")
  }
  const reviews = f.make()
  const review = await f.start(reviews, "critic")
  const initial = f.store.runs(review.id)[0]!
  await expect(reviews.run(review.id)).rejects.toThrow("Create response lost")
  f.host.create = create
  const prompt = f.host.prompt
  const inputs: string[] = []
  f.host.prompt = async (input) => {
    inputs.push(input.messageID)
    await prompt(input)
    throw new Error("Prompt response lost")
  }
  await expect(reviews.run(review.id)).rejects.toThrow("Prompt response lost")
  f.host.prompt = async (input) => {
    inputs.push(input.messageID)
    await prompt(input)
  }
  const result = await reviews.run(review.id)
  expect(result.agents[0]!.status).toBe("reviewed")
  expect(f.created).toEqual([initial.sessionId!])
  expect(inputs).toEqual([initial.promptMessageId!, initial.promptMessageId!])
  expect(f.store.runs(review.id)).toHaveLength(1)
})

test("cancellation stops prompt admission even when its acknowledgement is lost", async () => {
  const f = fixture()
  const reviews = f.make()
  const review = await f.start(reviews, "critic")
  const prompt = f.host.prompt
  const interrupt = f.host.interrupt
  const events: string[] = []
  f.host.interrupt = async (id) => {
    events.push("interrupt")
    await interrupt(id)
  }
  f.host.prompt = async (input) => {
    await reviews.cancel(review.id, "Owner cancelled")
    await prompt(input)
    events.push("admit prompt")
    throw new Error("Prompt response lost")
  }
  await reviews.run(review.id)
  expect(events).toEqual(["interrupt", "admit prompt", "interrupt"])
  expect(f.store.runs(review.id)[0]).toMatchObject({
    state: "cancelled",
    reason: "Owner cancelled",
  })
  expect(f.store.runs(review.id)).toHaveLength(1)
})

test("a lost admission followed by a failed stop remains open and recovers after restart", async () => {
  const f = fixture()
  const reviews = f.make()
  const otherLocation = f.make()
  const review = await f.start(reviews, "critic")
  const initial = f.store.runs(review.id)[0]!
  const prompt = f.host.prompt
  const stop = f.host.stop
  let admitted = false
  f.host.prompt = async (input) => {
    await otherLocation.cancel(review.id, "Owner cancelled")
    expect(f.store.review(review.id)!.settledAt).toBeNull()
    await prompt(input)
    admitted = true
    throw new Error("Prompt acknowledgement lost")
  }
  f.host.stop = async (sessionID, messageID) => {
    if (admitted) throw new Error("Native stop transport failed")
    return stop.call(f.host, sessionID, messageID)
  }
  await expect(reviews.run(review.id)).rejects.toThrow("Native stop transport failed")
  expect(f.store.review(review.id)!.settledAt).toBeNull()
  expect(f.store.run(initial.id)).toMatchObject({
    state: "cancelled",
    sessionId: initial.sessionId,
  })
  expect(f.store.run(initial.id)!.reason).toContain("Owner cancelled\nNative stop:")
  expect(f.notices).toHaveLength(1)
  expect(f.notices[0]!.text).toContain("Native stop transport failed")
  f.host.stop = stop
  const restarted = f.make()
  await restarted.tick()
  expect(f.store.review(review.id)!.settledAt).not.toBeNull()
  expect(f.store.run(initial.id)!.reason).toBe("Owner cancelled")
  expect(f.store.runs(review.id)).toHaveLength(1)
  expect(f.created).toEqual([initial.sessionId!])
})

test("a failed first stop remains reachable and a draining stop does not settle early", async () => {
  const f = fixture(() => "hang")
  const reviews = f.make()
  const review = await f.start(reviews, "critic")
  await reviews.advance(review.id)
  const stop = f.host.stop
  f.host.stop = async () => {
    throw new Error("First stop refused")
  }
  await expect(reviews.cancel(review.id, "Owner cancelled")).rejects.toThrow("First stop refused")
  expect(f.store.review(review.id)!.settledAt).toBeNull()
  f.host.stop = async () => false
  await f.make().tick()
  expect(f.store.review(review.id)!.settledAt).toBeNull()
  expect(f.store.runs(review.id)[0]!.state).toBe("cancelled")
  f.host.stop = stop
  await f.make().tick()
  expect(f.store.review(review.id)!.settledAt).not.toBeNull()
  expect(f.store.runs(review.id)[0]!.reason).toBe("Owner cancelled")
})

test("background host errors notify once per current cause and recover without replacing a child", async () => {
  const f = fixture()
  const create = f.host.create
  f.host.create = async () => {
    throw new Error("Native configuration refused")
  }
  const reviews = f.make()
  const review = await f.start(reviews, "critic")
  const initial = f.store.runs(review.id)[0]!
  await reviews.tick()
  await reviews.tick()
  expect(f.notices).toHaveLength(1)
  expect(f.notices[0]!.text).toContain("Native configuration refused")
  expect(f.notices[0]!.text).toContain("lz-plan-review")
  f.host.create = async () => {
    throw new Error("Native project is unavailable")
  }
  await reviews.tick()
  expect(f.notices).toHaveLength(2)
  f.host.create = create
  await reviews.tick()
  expect(f.notices).toHaveLength(3)
  expect(f.notices[2]!.id).toBe(reviewNoticeID(review.id))
  expect(f.store.runs(review.id)).toHaveLength(1)
  expect(f.store.run(initial.id)!.state).toBe("reviewed")
})

test("an ambiguous recovery-notice delivery retries the same notice id", async () => {
  const f = fixture()
  f.host.create = async () => {
    throw new Error("Native configuration refused")
  }
  const sent: string[] = []
  const reviews = f.make(async (_session, id) => {
    sent.push(id)
    if (sent.length === 1) throw new Error("notice acknowledgement lost")
  })
  const review = await f.start(reviews, "critic")
  await reviews.tick()
  await reviews.tick()
  await reviews.tick()
  expect(sent).toHaveLength(2)
  expect(sent[0]).toBe(sent[1])
  expect(f.store.runs(review.id)[0]!.state).toBe("starting")
})

test("a cancellation during a failed host call keeps the cancellation authoritative", async () => {
  const f = fixture()
  const reviews = f.make()
  const review = await f.start(reviews, "critic")
  f.host.create = async () => {
    await reviews.cancel(review.id, "Owner cancelled")
    throw new Error("late refusal")
  }
  const result = await reviews.run(review.id)
  expect(result.agents[0]).toMatchObject({ status: "not-run", reason: "Owner cancelled" })
  expect(f.store.runs(review.id)[0]).toMatchObject({
    state: "cancelled",
    reason: "Owner cancelled",
  })
})

test("a successful create after cancellation never prompts the cancelled reviewer", async () => {
  const f = fixture()
  const reviews = f.make()
  const review = await f.start(reviews, "critic")
  const create = f.host.create
  const prompt = f.host.prompt
  let prompts = 0
  f.host.create = async (input) => {
    const result = await create(input)
    await reviews.cancel(review.id, "Owner cancelled")
    return result
  }
  f.host.prompt = async (input) => {
    prompts++
    await prompt(input)
  }
  await reviews.run(review.id)
  expect(f.store.runs(review.id)[0]!.state).toBe("cancelled")
  expect(prompts).toBe(0)
})

test("overlapping advancement shares one observation and cannot publish an obsolete error", async () => {
  const f = fixture(() => "slow")
  const reviews = f.make()
  const review = await f.start(reviews, "critic")
  await reviews.advance(review.id)
  const observe = f.host.observe
  const held = Promise.withResolvers<PlanningObservation>()
  let reads = 0
  f.host.observe = async () => {
    reads++
    return held.promise
  }
  const first = reviews.advance(review.id)
  const second = f.make().advance(review.id)
  expect(second).toBe(first)
  await Promise.resolve()
  expect(reads).toBe(1)
  held.reject(new Error("Host temporarily unreachable"))
  const outcomes = await Promise.allSettled([first, second])
  expect(outcomes.every((result) => result.status === "rejected")).toBe(true)
  f.host.observe = observe
  await reviews.advance(review.id)
  expect(f.store.runs(review.id)[0]).toMatchObject({ state: "running", reason: null })
  f.finish()
  const result = await reviews.run(review.id)
  expect(result.agents[0]!.status).toBe("reviewed")
})

test("advancement ownership is isolated between databases even for the same review id", async () => {
  const f = fixture(() => "hang")
  const reviews = f.make()
  const review = await f.start(reviews, "critic")
  await reviews.advance(review.id)
  const held = Promise.withResolvers<PlanningObservation>()
  f.host.observe = async () => held.promise
  const first = reviews.advance(review.id)
  const elsewhere = fixture()
  const second = elsewhere.make().advance(review.id)
  expect(second).not.toBe(first)
  held.resolve({ found: true, updatedAt: 1_000, busyAt: 1_000 })
  expect(await second).toBeUndefined()
  await first
})

test("host error messages are preserved and credentials are redacted before storing", async () => {
  const f = fixture()
  const key = `sk-${"secret".repeat(10)}`
  f.host.create = async () => {
    throw { message: `Provider refused authorization api_key=${key}` }
  }
  const reviews = f.make()
  const review = await f.start(reviews, "critic")
  await expect(reviews.advance(review.id)).rejects.toThrow("Provider refused authorization")
  const reason = f.store.runs(review.id)[0]!.reason!
  expect(reason).toContain("Provider refused authorization")
  expect(reason).not.toContain(key)
  expect(reason).not.toContain("[object Object]")
})

test("planning findings outside a reviewer's lens reach Architect without a new format", async () => {
  const f = fixture()
  f.host.reply = async () => ({
    text: JSON.stringify({
      agent: "grounding",
      status: "reviewed",
      checked: ["source claims"],
      findings: [
        {
          id: "cross-lens",
          severity: "major",
          confidence: "confirmed",
          target: { unit: "plan-link", field: "other" },
          what: "A stored secret is exposed",
          failureScenario: "A response exposes a credential",
          evidence: ["src/a.ts:1"],
          suggestion: "Use existing credential redaction",
        },
      ],
      questions: [],
    }),
    finish: "stop",
    inputTokens: 10,
    outputTokens: 10,
    cacheReadTokens: 0,
  })
  const reviews = f.make()
  const review = await f.start(reviews, "grounding")
  const result = await reviews.run(review.id)
  expect(result.findings).toHaveLength(1)
  expect(result.findings[0]).toMatchObject({
    source: "grounding",
    agentFindingId: "cross-lens",
    field: "other",
  })
})

test("agents that succeed settle the review with findings at the reviewed revision", async () => {
  const f = fixture()
  const reviews = f.make()
  const review = await f.start(reviews, "comprehension", "grounding")
  expect(f.store.planning("p1")!.state).toBe("in-review")
  const result = await reviews.run(review.id)
  expect(result.agents.map((a) => [a.agent, a.status])).toEqual([
    ["comprehension", "reviewed"],
    ["grounding", "reviewed"],
  ])
  expect(result.findings).toHaveLength(2)
  expect(result.findings.every((x) => x.revision === 3)).toBe(true)
  expect(result.questions).toHaveLength(2)
  expect(f.store.planning("p1")!.state).toBe("questions-open")
  expect(f.store.review(review.id)!.returnedAt).not.toBeNull()
  expect(f.notices).toEqual([])
  expect(result.summary).toMatchObject({ agents: 2, notRun: 0, tokens: 2400 })
  await reviews.tick()
  expect(f.notices).toEqual([])
})

test("planning children must use the shared end tool and rebind a missing call", async () => {
  const f = fixture()
  const reviews = f.make(undefined, { completion: true })
  const review = await f.start(reviews, "critic")
  const run = f.store.runs(review.id)[0]!
  await reviews.advance(review.id)
  const rebound = f.store.run(run.id)!
  expect(f.prompts).toHaveLength(2)
  expect(f.prompts[1]!.text).toContain(PLANNING_COMPLETION_TOOL)
  expect(rebound.promptMessageId).toBe(f.prompts[1]!.messageID)
  expect(f.store.roleCompletion(run.id)).toMatchObject({
    sessionID: run.sessionId,
    inputID: f.prompts[1]!.messageID,
    routeState: "awaiting_work",
  })
})

test("pending planning input is not consumed and an unacknowledged reminder retries exactly", async () => {
  const f = fixture()
  const reviews = f.make(undefined, { completion: true })
  const review = await f.start(reviews, "critic")
  const run = f.store.runs(review.id)[0]!
  const observe = f.host.observe
  let inputState: "pending" | "missing" | "settled" = "pending"
  f.host.observe = async (sessionID, inputID) => ({
    ...(await observe(sessionID, inputID)),
    inputState,
  })
  await reviews.advance(review.id)
  expect(f.prompts).toHaveLength(1)
  expect(f.store.run(run.id)?.state).toBe("running")

  inputState = "missing"
  const prompt = f.host.prompt
  let loseReminder = true
  f.host.prompt = async (input) => {
    if (loseReminder) {
      loseReminder = false
      throw new Error("lost reminder acknowledgement")
    }
    await prompt(input)
  }
  await expect(reviews.advance(review.id)).rejects.toThrow("lost reminder acknowledgement")
  expect(f.store.run(run.id)?.promptMessageId).toBe(run.promptMessageId)
  inputState = "missing"
  await reviews.advance(review.id)
  expect(f.prompts).toHaveLength(2)
  expect(f.prompts[1]!.messageID).toBe(run.promptMessageId!)

  inputState = "settled"
  loseReminder = true
  await expect(reviews.advance(review.id)).rejects.toThrow("lost reminder acknowledgement")
  const reboundID = f.store.run(run.id)!.promptMessageId!
  expect(reboundID).not.toBe(run.promptMessageId!)
  expect(f.store.roleCompletion(run.id)).toMatchObject({ reminderCount: 1, inputID: reboundID })

  inputState = "missing"
  await reviews.advance(review.id)
  expect(f.prompts).toHaveLength(3)
  expect(f.prompts[2]!.messageID).toBe(reboundID)
  expect(f.store.run(run.id)?.state).toBe("running")

  // The reminder itself is bounded durably. A second settled turn fails the
  // owning planning run and does not create another native input.
  inputState = "settled"
  await reviews.advance(review.id)
  expect(f.prompts).toHaveLength(3)
  expect(f.store.run(run.id)).toMatchObject({
    state: "failed",
    reason: expect.stringContaining("after one reminder"),
  })
  expect(f.store.roleCompletion(run.id)).toMatchObject({
    reminderCount: 1,
    routeState: "awaiting_work",
    failureCount: 0,
  })
  expect(f.store.review(review.id)?.settledAt).not.toBeNull()
  const failedSession = f.store.run(run.id)!.sessionId
  await reviews.advance(review.id)
  expect(f.store.runs(review.id)).toHaveLength(1)
  expect(f.store.run(run.id)?.sessionId).toBe(failedSession)
})

test("restart reuses an admitted planning input without duplicating the native turn", async () => {
  const f = fixture()
  const reviews = f.make(undefined, { completion: true })
  const review = await f.start(reviews, "critic")
  const observe = f.host.observe
  let admitted = false
  const prompt = f.host.prompt
  f.host.prompt = async (input) => {
    await prompt(input)
    admitted = true
  }
  f.host.observe = async (sessionID, inputID) => {
    const result = await observe(sessionID, inputID)
    if (!admitted && result.found && inputID) return { ...result, inputState: "missing" as const }
    return { ...result, inputState: "pending" as const }
  }
  await reviews.advance(review.id)
  expect(f.prompts).toHaveLength(1)

  const restarted = f.make(undefined, { completion: true })
  await restarted.advance(review.id)
  expect(f.prompts).toHaveLength(1)
})

test("a planning end-tool result is parsed and settled after Jev", async () => {
  const f = fixture()
  const reviews = f.make(undefined, { completion: true })
  const review = await f.start(reviews, "critic")
  const run = f.store.runs(review.id)[0]!
  await reviews.advance(review.id)
  const completion = f.store.roleCompletion(run.id)!
  f.repository.atomic((db) =>
    db.exec(
      `CREATE TABLE IF NOT EXISTS runner_completion_replies (
        operation_id TEXT NOT NULL, input_id TEXT NOT NULL, assistant_id TEXT NOT NULL,
        call_id TEXT NOT NULL, reply TEXT NOT NULL,
        PRIMARY KEY(operation_id,input_id,assistant_id,call_id)
      )`,
    ),
  )
  const key = {
    operationID: run.id,
    inputID: completion.inputID,
    assistantID: "assistant-1",
    callID: "completion-1",
  }
  const work = reply("critic")
  expect(validatePlanningCompletion(work, "readiness")).toEqual({
    error: "Planning result belongs to critic, not readiness.",
  })
  const common = {
    repository: f.repository,
    key,
    sessionID: run.sessionId!,
    role: "critic" as const,
    validate: validatePlanningCompletion,
    judge: async () => ({ accepted: true, score: 1 }),
    active: (db: Parameters<typeof planningCompletionIsActive>[0]) =>
      planningCompletionIsActive(db, run.id),
  }
  expect(
    await submitRoleCompletion({
      ...common,
      submission: { work },
    }),
  ).toMatchObject({ status: "need-self-eval-packet" })
  expect(
    await submitRoleCompletion({
      ...common,
      key: { ...key, callID: "completion-2" },
      submission: {
        selfEvaluation: {
          worked: "Reviewed the write scope.",
          wentWrong: "Nothing went wrong.",
          struggled: "No obstacle.",
          recommendations: "Keep the scope explicit.",
        },
      },
    }),
  ).toMatchObject({ status: "passed" })
  await reviews.advance(review.id)
  expect(f.store.run(run.id)).toMatchObject({ state: "reviewed" })
  expect(JSON.parse(f.store.run(run.id)!.rawReply!)).toMatchObject({ agent: "critic" })
})

test("malformed output is retried once; two failures are not-run, never clean", async () => {
  const f = fixture((agent, nth) =>
    agent === "grounding" ? (nth === 1 ? "malformed" : "ok") : "malformed",
  )
  const reviews = f.make()
  const review = await f.start(reviews, "comprehension", "grounding")
  const result = await reviews.run(review.id)
  const grounding = result.agents.find((a) => a.agent === "grounding")!
  expect(grounding).toMatchObject({ status: "reviewed", attempts: 2 })
  const comprehension = result.agents.find((a) => a.agent === "comprehension")!
  expect(comprehension).toMatchObject({ status: "not-run", attempts: 2 })
  expect(comprehension.reason).toStartWith("malformed:")
  const runs = f.store.runs(review.id).filter((r) => r.agent === "grounding")
  expect(runs[0]).toMatchObject({ state: "failed" })
  expect(runs[0]!.reason).toStartWith("malformed:")
  expect(runs[0]!.rawReply).toContain('{"agent":"grounding"')
  expect(result.summary.notRun).toBe(1)
})

test("a reply cut off by length fails as truncated", async () => {
  const f = fixture(() => "truncated")
  const reviews = f.make()
  const review = await f.start(reviews, "critic")
  const result = await reviews.run(review.id)
  expect(result.agents[0]).toMatchObject({ status: "not-run", reason: "truncated" })
})

test("a quiet agent is never interrupted on elapsed time; it keeps running", async () => {
  const f = fixture(() => "hang")
  const reviews = f.make()
  const review = await f.start(reviews, "readiness")
  for (let i = 0; i < 8; i++) {
    await reviews.advance(review.id)
    f.clock.t += 24 * 3_600_000
  }
  expect(f.store.review(review.id)!.settledAt).toBeFalsy()
  expect(f.interrupts).toHaveLength(0)
  expect(f.store.runs(review.id).map((run) => run.state)).toEqual(["running"])
})

test("a restart mid-review finishes from stored state and reports once", async () => {
  const f = fixture(() => "slow")
  const first = f.make()
  const review = await f.start(first, "comprehension", "grounding")
  await first.advance(review.id)
  expect(f.store.runs(review.id).map((r) => r.state)).toEqual(["running", "running"])
  // The executor is dropped; a new one on the same database takes over.
  const second = f.make()
  f.finish()
  for (let i = 0; i < 5 && !f.store.review(review.id)!.settledAt; i++) await second.tick()
  expect(f.store.review(review.id)!.settledAt).not.toBeNull()
  expect(f.notices).toHaveLength(1)
  expect(f.notices[0]!.id).toBe(reviewNoticeID(review.id))
  expect(f.notices[0]!.sessionID).toBe("arch")
  expect(f.notices[0]!.text).toStartWith("[lz-notice kind=planning-review plan=p1 v=3]")
  await second.tick()
  await second.tick()
  expect(f.notices).toHaveLength(1)
})

test("a run left in starting whose child is missing is created again with the same session id", async () => {
  const f = fixture()
  const first = f.make()
  const review = await f.start(first, "critic")
  const run = f.store.runs(review.id)[0]!
  expect(run.state).toBe("starting")
  const second = f.make()
  await second.tick()
  expect(f.created).toContain(run.sessionId!)
  expect(f.store.runs(review.id)[0]!.sessionId).toBe(run.sessionId!)
})

test("an abort interrupts the children and records both agents cancelled", async () => {
  const f = fixture(() => "slow")
  const reviews = f.make()
  const review = await f.start(reviews, "comprehension", "grounding")
  const abort = new AbortController()
  const pending = reviews.run(review.id, abort.signal)
  await new Promise((resolve) => setTimeout(resolve, 20))
  abort.abort()
  const result = await pending
  expect(result.agents.map((a) => [a.status, a.reason])).toEqual([
    ["not-run", "cancelled"],
    ["not-run", "cancelled"],
  ])
  expect(f.interrupts).toHaveLength(2)
  expect(f.store.planning("p1")!.state).toBe("questions-open")
})

test("completed review polls release their abort listeners before the caller ends", async () => {
  const f = fixture(() => "slow")
  const reviews = f.make()
  const review = await f.start(reviews, "grounding")
  const controller = new AbortController()
  const pending = reviews.run(review.id, controller.signal)
  try {
    await Bun.sleep(40)
    f.finish()
    await pending
    expect(controller.signal.aborted).toBe(false)
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
  } finally {
    controller.abort()
    await pending
  }
})

test("a revision stored during the review leaves its findings at the reviewed revision, stale", async () => {
  const f = fixture(() => "slow")
  const reviews = f.make()
  const review = await f.start(reviews, "grounding")
  await reviews.advance(review.id)
  f.append("src/b.ts")
  f.finish()
  const result = await reviews.run(review.id)
  expect(result.revision).toBe(3)
  expect(f.store.planning("p1")!.state).toBe("questions-open")
  const view = planningView(f.store, "proj", "p1")!
  const scope = view.findings.find((x) => x.field === "write-scope")!
  expect(scope.revision).toBe(3)
  expect(scope.stale).toBe(true)
})

test("planning children take no delegated-agent admission", async () => {
  const f = fixture()
  const count = () =>
    f.repository.read((db) => {
      const table = db
        .query("SELECT 1 FROM sqlite_master WHERE name='delegated_agent_admissions'")
        .get()
      return table
        ? (db.query("SELECT COUNT(*) AS n FROM delegated_agent_admissions").get() as { n: number })
            .n
        : 0
    })
  const before = count()
  const reviews = f.make()
  const review = await f.start(reviews, "grounding", "critic")
  await reviews.run(review.id)
  expect(count()).toBe(before)
})

test("idle reconciliation advances only the indexed active planning child", async () => {
  const f = fixture()
  const reviews = f.make()
  const review = await f.start(reviews, "critic")
  const sessionID = f.store.runs(review.id)[0]!.sessionId!
  expect(await reviews.checkIdleSubmission("unrelated-session")).toBe(false)
  expect(await reviews.checkIdleSubmission(sessionID)).toBe(true)
  expect(f.store.review(review.id)?.settledAt).toBeDefined()
})

test("an open review of the same plan, stage and revision is joined, and a path missing from the map is a finding", async () => {
  const f = fixture(() => "slow")
  const reviews = f.make()
  f.append("src/missing.ts")
  const one = await f.start(reviews, "grounding")
  const two = await f.start(reviews, "grounding")
  expect(two.id).toBe(one.id)
  const own = f.store.findings("p1").filter((x) => x.source === "path-check")
  expect(own).toHaveLength(1)
  expect(own[0]).toMatchObject({ revision: 4, severity: "major", draftId: "plan-link" })
})

test("an idle tick with settled history reads no review rows and makes no host call", async () => {
  const f = fixture()
  const reviews = f.make()
  // History: three settled, returned reviews with their runs, findings and questions.
  for (let round = 0; round < 3; round++) {
    const review = await f.start(reviews, "comprehension", "grounding")
    await reviews.run(review.id)
    expect(f.store.review(review.id)!.settledAt).not.toBeNull()
  }
  await reviews.tick()
  const created = f.created.length
  const interrupts = f.interrupts.length
  const notices = f.notices.length

  const meter = meterRepository(f.repository)
  await reviews.tick()
  await reviews.tick()
  meter.stop()
  if (process.env.READ_SWEEP_NUMBERS)
    console.log(
      `[read-sweep] idle planning tick x2 rows=${meter.rows} bytes=${meter.bytes} statements=${meter.statements.length}`,
    )
  // One probe per tick for open or unannounced reviews: none.
  expect(meter.rows).toBe(0)
  expect(meter.statements.length).toBe(2)
  expect([f.created.length, f.interrupts.length, f.notices.length]).toEqual([
    created,
    interrupts,
    notices,
  ])
})

test("idle review ticks read one stamp each and write nothing", async () => {
  const f = fixture()
  const reviews = f.make()
  const review = await f.start(reviews, "comprehension")
  await reviews.run(review.id)
  await reviews.tick()
  let reads = 0
  let writes = 0
  const read = f.repository.read.bind(f.repository)
  const atomic = f.repository.atomic.bind(f.repository)
  f.repository.read = ((run: never) => {
    reads++
    return read(run)
  }) as typeof f.repository.read
  f.repository.atomic = ((run: never) => {
    writes++
    return atomic(run)
  }) as typeof f.repository.atomic
  for (let i = 0; i < 60; i++) await reviews.tick()
  f.repository.read = read
  f.repository.atomic = atomic
  if (process.env.READ_SWEEP_NUMBERS)
    console.log(`[planning-tick] 60 idle ticks reads=${reads} writes=${writes}`)
  expect(writes).toBe(0)
  // One probe per tick, however many reviews are settled behind it.
  expect(reads).toBe(60)
}, 120_000)

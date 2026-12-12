import { expect, test } from "bun:test"
import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import { collectTools } from "../test/tool-inventory.ts"
import { explainInvalidInput, exampleFor, usageFor, zodInput } from "./tool-input.ts"
import { registerToolResults } from "./tool-results.ts"

const tools = await collectTools()

test("every registered tool renders full usage with a valid example", () => {
  expect(tools.size).toBeGreaterThan(40)
  for (const [name, tool] of tools) {
    const schema = zodInput(tool.input)
    expect(schema, `${name} has a Zod schema behind its input`).toBeDefined()
    const usage = usageFor(name, tool.input)
    expect(usage, name).toContain(`Usage of ${name}`)
    const example = exampleFor(name, tool.input)
    expect(example, `${name} has an example that its own schema accepts`).toBeDefined()
    expect(schema!.safeParse(example).success).toBe(true)
    expect(usage).toContain(JSON.stringify(example))
  }
})

test("local source search and expansion are registered as direct, schema-bound tools", () => {
  expect(tools.get("lz-source-search")?.input).toBeDefined()
  expect(tools.get("lz-source-expand")?.input).toBeDefined()
  expect(tools.get("lz-source-search")?.options).toMatchObject({ codemode: true, pinned: true })
  expect(tools.get("lz-source-expand")?.options).toMatchObject({ codemode: true, pinned: true })
})

test("usage names every top-level field and marks it required or optional", () => {
  const usage = usageFor("lz-submit-task", tools.get("lz-submit-task")!.input)!
  expect(usage).toMatch(/idempotencyKey {2}string, required/)
  expect(usage).toMatch(/guidance {2}string, optional/)
  expect(usage).toMatch(/evidence {2}array of object \| object, required/)
})

test("a wrong call names what was wrong in plain words, then the usage, and nothing else", () => {
  const input = tools.get("lz-submit-task")!.input
  const text = explainInvalidInput("lz-submit-task", input, {
    objective: 7,
    taskObjective: "typo",
    idempotencyKey: "",
  })!
  const [head, ...rest] = text.split("\n\nUsage of ")
  expect(head).toContain("lz-submit-task was called with arguments that do not match its input:")
  expect(head).toContain("- objective: expected string, got the number 7.")
  expect(head).toContain("- idempotencyKey: must be at least 1 character")
  expect(head).toContain('unknown field "taskObjective"; allowed: ')
  expect(head).toContain("- acceptance: required, missing.")
  expect(rest).toHaveLength(1)
  expect(rest[0]).toMatch(/\nExample:\n {2}\{/)
  expect(text).not.toContain("Arguments provided")
})

test("a correct call, or a failure that is not about the arguments, explains nothing", () => {
  const input = tools.get("lz-report-progress")!.input
  expect(explainInvalidInput("lz-report-progress", input, { message: "done" })).toBeUndefined()
  expect(explainInvalidInput("lz-unknown", { type: "object" }, {})).toBeUndefined()
})

function hooked(
  listed = [...tools.entries()].map(([name, tool]) => ({ ...tool, id: name })),
  listFails = false,
) {
  let handler: ((event: never) => Effect.Effect<void>) | undefined
  const ctx = {
    location: { directory: "/project" },
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.succeed({
          projectID: sessionID === "ses-foreign" ? "other" : "project",
          location: { directory: "/project" },
        }),
    },
    tool: {
      hook: (_name: string, callback: typeof handler) =>
        Effect.sync(() => {
          handler = callback
          return { dispose: Effect.void }
        }),
      list: () =>
        listFails ? Effect.fail(new Error("Catalog unavailable")) : Effect.succeed(listed),
    },
  }
  Effect.runSync(Effect.scoped(registerToolResults(ctx as never, "project")))
  return (event: object) => Effect.runPromise(handler!(event as never))
}

test("the shared after-hook explains invalid input and runtime failures without changing successes", async () => {
  const run = hooked()
  const bad = {
    tool: "lz-report-progress",
    input: { note: "wrong field" },
    status: "error",
    error: new Tool.Error({
      message: 'Invalid arguments for tool "lz-report-progress":\n- message',
    }),
  }
  await run(bad)
  expect(bad.error).toBeInstanceOf(Tool.Error)
  expect(bad.error.message).toContain("- message: required, missing.")
  expect(bad.error.message).toContain('unknown field "note"; allowed: message')
  expect(bad.error.message).toContain("Usage of lz-report-progress")
  expect(bad.error.message).toContain('{"message":"x"}')
  expect(bad.error.message).toStartWith('Invalid arguments for tool "lz-report-progress"')

  const repaired = {
    ...bad,
    error: new Tool.Error({
      message: `bad\n\nThere is no "bash" tool, so this ran as "lz-report-progress". Call "lz-report-progress" directly.`,
    }),
  }
  await run(repaired)
  expect(repaired.error.message).toContain("Usage of lz-report-progress")
  expect(repaired.error.message).toMatch(/Call "lz-report-progress" directly\.$/)

  const failedForAnotherReason = {
    ...bad,
    input: { message: "fine" },
    error: new Tool.Error({ message: "database is locked" }),
  }
  await run(failedForAnotherReason)
  expect(failedForAnotherReason.error.message).toStartWith("database is locked")
  expect(failedForAnotherReason.error.message).toContain("Next action:")

  const foreign = { ...bad, tool: "shell", error: new Tool.Error({ message: "nope" }) }
  await run(foreign)
  expect(foreign.error.message).toBe("nope")

  const ok = {
    tool: "lz-report-progress",
    input: { message: "fine" },
    status: "completed",
    result: { content: "ok" },
  }
  await run(ok)
  expect(ok.result).toEqual({ content: "ok" })
})

test("every inventoried LAZERS tool carries a compact next operation on failure", async () => {
  const run = hooked()
  for (const [name, tool] of tools) {
    const failure = {
      tool: name,
      input: exampleFor(name, tool.input),
      status: "error",
      error: new Tool.Error({ message: "Current prerequisite missing" }),
    }
    await run(failure)
    expect(failure.error.message, name).toStartWith("Current prerequisite missing")
    expect(failure.error.message, name).toContain("Next action:")
    const next = failure.error.message.split("Next action: ")[1]!
    expect(next.length, name).toBeLessThan(500)
    expect(next, name).not.toMatch(/do not|must not|never|cannot|can't/i)
  }
})

test("integration refusal explains the corrected plan versus task call without assuming a branch", async () => {
  const run = hooked()
  const event = {
    tool: "lz-plan-command",
    input: {
      requestID: "settle",
      planID: "123e4567-e89b-42d3-a456-426614174000",
      action: "integrated",
    },
    status: "error",
    error: new Tool.Error({
      message: "Integration requires a reviewed target branch",
      metadata: { retained: true },
    }),
  }
  await run(event)
  expect(event.error.message).toContain("targetBranch, accepted artifact and reason")
  expect(event.error.message).toContain("omit taskID and integrationAttempts for plan settlement")
  expect(event.error.message).toContain("plan's recorded integration target")
  expect(event.error.metadata).toEqual({ retained: true })
  await run(event)
  expect(event.error.message.match(/Next action:/g)).toHaveLength(1)
})

test("structured and partial refusals keep their facts and carry guidance in Code Mode and text", async () => {
  const run = hooked()
  for (const output of [
    { refused: "PROJECT_NOT_REGISTERED" },
    { refused: "PROFILE_INVALID", issues: ["verify command missing"] },
    { applied: 1, refused: [{ id: "finding", reason: "already resolved" }], openCount: 2 },
    { status: "refused", next: ["lz-fallow-config"], nothingQueued: true },
    { status: "blocked", reason: "native effect failed" },
    { ok: false, refusal: "PROJECT_MISSING" },
    { status: "error", message: "Task read failed" },
    { status: "unavailable", taskID: "missing" },
    { status: "conflict", message: "Handoff already finalized" },
  ]) {
    const event = {
      tool: "lz-project-profile",
      input: {},
      status: "completed",
      result: { output: output as Record<string, unknown>, content: JSON.stringify(output) },
    }
    await run(event)
    expect(event.result.output).toMatchObject(output)
    expect(event.result.output.nextAction).toContain("Next action:")
    expect(event.result.content).toContain("Next action:")
    expect(JSON.parse(event.result.content)).toMatchObject(output)
    expect(JSON.parse(event.result.content).nextAction).toEqual(event.result.output.nextAction)
    const once = structuredClone(event.result)
    await run(event)
    expect(event.result).toEqual(once)
  }
  const contentOnly = {
    tool: "lz-submit-plan",
    input: {},
    status: "completed",
    result: {
      content: [{ type: "text", text: '{"status":"refused","code":"FALLOW_CONFIG_REQUIRED"}' }],
    },
  }
  await run(contentOnly)
  expect(contentOnly.result.content.at(-1)?.text).toContain("Next action:")
  await run(contentOnly)
  expect(contentOnly.result.content).toHaveLength(1)
  expect(JSON.parse(contentOnly.result.content[0]!.text).code).toBe("FALLOW_CONFIG_REQUIRED")

  for (const result of [
    { output: "Refused: Integration requires a reviewed target branch" },
    { content: "Rejected: the current task revision is stale" },
    { content: [{ type: "text", text: "Denied: the project is not registered" }] },
  ]) {
    const event = {
      tool: "lz-plan-command",
      input: { action: "integrated" },
      status: "completed",
      result,
    }
    await run(event)
    const serialized = JSON.stringify(event.result)
    expect(serialized).toContain("Next action:")
    await run(event)
    expect(JSON.stringify(event.result)).toBe(serialized)
  }
})

test("history, empty refused lists and successful results do not acquire refusal instructions", async () => {
  const run = hooked()
  for (const output of [
    { applied: 2, refused: [] },
    { history: [{ status: "blocked" }] },
    { status: "accepted" },
    { refused: "done", nextAction: "Inspect the current plan; it is already integrated." },
  ]) {
    const event = {
      tool: "lz-inspect-plan",
      input: {},
      status: "completed",
      result: { output, content: JSON.stringify(output) },
    }
    const before = structuredClone(event.result)
    await run(event)
    expect(event.result).toEqual(before)
  }
})

test("an unavailable advisory tool keeps its authored next step across native and Code Mode results", async () => {
  const next = {
    action: "submit",
    tool: "lz-submit-task",
    instruction: "Continue with Architect review.",
  }
  const run = hooked()
  for (const output of [
    { status: "unavailable", next },
    { status: "stale", next: "Read current review" },
  ]) {
    for (const result of [
      { output, content: JSON.stringify(output) },
      { content: JSON.stringify(output) },
      { content: [{ type: "text", text: JSON.stringify(output) }] },
    ]) {
      const event = { tool: "lz-verify-task", input: {}, status: "completed", result }
      const original = structuredClone(result)
      await run(event)
      expect(event.result).toEqual(original)
    }
  }
})

test("native tool failures in this project carry recovery, while foreign sessions remain untouched", async () => {
  const run = hooked()
  const event = {
    tool: "shell",
    input: {},
    sessionID: "ses-owned",
    status: "error",
    error: new Tool.Error({ message: "Permission denied" }),
  }
  await run(event)
  expect(event.error.message).toStartWith("Permission denied")
  expect(event.error.message).toContain("Next action:")
  const foreign = {
    ...event,
    sessionID: "ses-foreign",
    error: new Tool.Error({ message: "Permission denied" }),
  }
  await run(foreign)
  expect(foreign.error.message).toBe("Permission denied")
})

test("an unavailable tool catalog does not replace the original refusal or prevent recovery guidance", async () => {
  const run = hooked([], true)
  const event = {
    tool: "lz-plan-command",
    input: { action: "integrated" },
    status: "error",
    error: new Tool.Error({ message: "Integration requires a reviewed target branch" }),
  }
  await run(event)
  expect(event.error.message).toStartWith("Integration requires a reviewed target branch")
  expect(event.error.message).toContain("Next action:")
})

test("invalid arguments do not hide a permission refusal behind input repair guidance", async () => {
  const run = hooked()
  const event = {
    tool: "lz-report-progress",
    input: { note: "wrong field" },
    status: "error",
    error: new Tool.Error({ message: "Permission denied by configured project rules" }),
  }
  await run(event)
  expect(event.error.message).toStartWith("Permission denied by configured project rules")
  expect(event.error.message).toContain("message: required, missing")
  expect(event.error.message).toContain("Next action:")
})

test("an empty repository selection gives a path-discovery retry instead of generic recovery policy", async () => {
  const event = {
    tool: "lz-repo-snapshot",
    input: {
      repository: "anomalyco/opencode",
      ref: "pinned",
      include: ["packages/ui/src/components/dialog/**"],
    },
    status: "error",
    error: new Tool.Error({ message: "Repository selection contains no source files" }),
  }
  await hooked()(event)
  expect(event.error.message).toContain("same repository and ref with include omitted")
  expect(event.error.message).toContain("select the relevant paths from that snapshot")
  expect(event.error.message).not.toMatch(
    /request key|permission|cancellation|lz-report-progress|do not/i,
  )
})

test("keyed transport retries preserve identity; corrected arguments use their own next operation", async () => {
  const run = hooked()
  const event = {
    tool: "lz-plan-command",
    input: {
      requestID: "settle",
      planID: "123e4567-e89b-42d3-a456-426614174000",
      action: "integrated",
      targetBranch: "main",
      artifact: "a".repeat(40),
      reason: "Record the reviewed landing",
    },
    status: "error",
    error: new Tool.Error({ message: "Connection reset before acknowledgement" }),
  }
  await run(event)
  expect(event.error.message).toContain("same request key and input")
  expect(event.error.message).not.toContain("remaining review")
  const invalid = {
    ...event,
    input: { requestID: "settle", action: "integrated" },
    error: new Tool.Error({ message: "Invalid arguments" }),
  }
  await run(invalid)
  expect(invalid.error.message).toContain("Correct the listed arguments")
  expect(invalid.error.message).not.toContain("same request key and input")
})

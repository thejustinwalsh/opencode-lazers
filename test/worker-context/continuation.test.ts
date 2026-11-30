import { expect, test } from "bun:test"
import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { TokenCounter } from "repomix"
import { registerWorker } from "../../src/runner/roles.ts"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { recordTaskAdvice } from "../../src/tasks/advice.ts"
import { StubHorizons } from "../../src/runner/context-horizon.ts"
import { sourceFixture } from "./source.fixture.ts"
import type { ContextMessage } from "../../src/runner/context-stubs.ts"
import { stubRepeatedTaskContext } from "../../src/runner/worker-context.ts"

const read = (id: string, text: string): ContextMessage[] => [
  {
    id: `a-${id}`,
    role: "assistant",
    content: [
      {
        type: "tool-call",
        id,
        name: "execute",
        input: { code: 'return await tools["lz-get-task"]({taskID:"task"})' },
      },
    ],
  },
  { role: "tool", content: [{ type: "tool-result", id, result: { type: "text", value: text } }] },
]

test("registered worker continuation projects only later identical task/map blocks without rewriting history", async () => {
  const f = await sourceFixture(["draft.md"])
  mkdirSync(join(f.worker, "src"))
  writeFileSync(
    join(f.worker, "src/feature.ts"),
    Array.from({ length: 100 }, (_, i) => `export const workerContextCanary${i} = ${i}\n`).join(""),
  )
  writeFileSync(join(f.canonical, "draft.md"), "current source")
  let hook!: (context: never) => Effect.Effect<void>
  await Effect.runPromise(
    Effect.scoped(
      registerWorker(
        {
          agent: { transform: () => Effect.void },
          session: {
            hook: (name: string, callback: typeof hook) => {
              if (name === "context") hook = callback
              return Effect.void
            },
          },
          tool: { hook: () => Effect.void },
        } as unknown as Plugin.Context,
        f.store,
      ),
    ),
  )
  const attempt = f.store.attempts(f.planID)[0]!
  // Actual registered fetches, not synthetic task/map text.
  const full = await f.fetch()
  const again = await f.fetch()
  expect(again).toBe(full)
  const history: ContextMessage[] = [
    { id: "u", role: "user", content: "Implement." },
    ...read("first", full),
    ...read("again", again),
  ]
  const original = JSON.stringify(history)
  const project = async (messages: ContextMessage[]) => {
    const context = { sessionID: attempt.session_id, tools: {}, messages: [...messages] }
    await Effect.runPromise(hook(context as never))
    return context.messages
  }
  const projected = await project(history)
  const before = original.split("workerContextCanary").length - 1
  const after = JSON.stringify(projected).split("workerContextCanary").length - 1
  expect(before).toBe(200)
  expect(after).toBe(100)
  expect(JSON.stringify(history)).toBe(original)
  expect(projected.slice(0, 3)).toEqual(history.slice(0, 3))
  expect(JSON.stringify(projected)).toContain("lz-stub unchanged task instructions")
  const counter = new TokenCounter("o200k_base")
  await counter.init()
  try {
    const beforeTokens = counter.countTokens(original)
    const afterTokens = counter.countTokens(JSON.stringify(projected))
    expect(afterTokens).toBeLessThan(beforeTokens)
    console.log(
      JSON.stringify({
        probe: "worker-context",
        beforeOccurrences: before,
        afterOccurrences: after,
        beforeTokens,
        afterTokens,
      }),
    )
  } finally {
    counter.free()
  }
  // Late scope/advice and changed source remain whole; unchanged frozen map remains one copy.
  recordTaskAdvice(
    f.repository,
    {
      taskID: f.taskID,
      specRevision: 1,
      requestID: "late-guidance",
      expectedRevision: 0,
      findings: ["LATE-ADVICE"],
      implementationAdvice: ["Read current source."],
      references: [],
    },
    { sessionID: "owner", agent: "architect" },
  )
  writeFileSync(join(f.canonical, "draft.md"), "new source")
  const updated = await f.fetch()
  const late = await project([...history, ...read("late", updated)])
  expect(late.slice(0, projected.length)).toEqual(projected)
  expect(JSON.stringify(late)).toContain("LATE-ADVICE")
  expect(JSON.stringify(late)).toContain("new source")
  // With compaction removing the first copy, the retained full read becomes whole again.
  expect(await project(history.slice(3))).toEqual(history.slice(3))
  const horizons = new StubHorizons(100, () => 10)
  const horizon = horizons.horizonFor(attempt.session_id, history)
  expect(
    horizons.horizonFor(attempt.session_id, [...history, ...read("late", updated)]).horizon,
  ).toBe(horizon.horizon)
  // Retrieval is never changed by a projection.
  const retrieved = await f.fetch()
  expect(retrieved).toBe(updated)
  expect(retrieved).toContain("## Repository map")
  expect(retrieved).not.toContain("[lz-stub")
  f.close()
})

test("mixed programs, failed/structured results and user/native text are not task-read duplicates", () => {
  const full = `# Task ${crypto.randomUUID()} (LZ-1), revision 1\n\n${"task body ".repeat(60)}`
  const mixed = read("mixed", full)
  ;(mixed[0]!.content as { input: { code: string } }[])[0]!.input.code =
    'await tools["lz-get-task"]({taskID:"task"}); return await fetch("https://example.invalid")'
  const failed = read("failed", `Error: ${full}`)
  const structured = read("structured", JSON.stringify({ status: "found", instructions: full }))
  const history: ContextMessage[] = [
    ...read("first", full),
    ...mixed,
    ...failed,
    ...structured,
    { id: "native", role: "user", content: full },
  ]
  expect(stubRepeatedTaskContext(history)).toMatchObject({
    messages: history,
    stubbed: 0,
    saved: 0,
  })
})

import { expect, test } from "bun:test"
import { taskSourcePacket } from "../../../src/tasks/source-packet.ts"
import { getTaskDetail } from "../../../src/tasks/stream-query.ts"
import { fixture } from "./fixture.ts"

test("source packet preserves nested fences, deferred paths, measurement and lookup context", async () => {
  const f = await fixture()
  const attempt = await f.taskAndAttempt()
  const detail = await getTaskDetail(f.repository, { taskID: attempt.task_id })
  if (detail.status !== "found") throw new Error("missing fixture task")
  const context = {
    sessionID: attempt.session_id,
    agent: "lazers-implementor",
    signal: new AbortController().signal,
  }
  const canonical = `${f.root}/canonical`
  const result = await taskSourcePacket(
    {
      taskContext: async (principal, proposal) => {
        expect(principal).toBe(context)
        expect(proposal).toEqual(detail.task.proposal)
        return {
          workspace: f.root,
          tokens: 17,
          deferred: [{ path: "later.ts", workspace: canonical }],
          unavailable: [
            { path: "denied.ts", workspace: canonical, reason: "permission not granted" },
          ],
          entries: [
            { path: "notes.md", workspace: f.root, level: "full", text: "```ts\ncode\n```\n````" },
          ],
        }
      },
    },
    detail,
    context,
  )
  expect(result.tokens).toBe(17)
  expect(result.text).toContain("`````\n```ts\ncode\n```\n````\n`````")
  expect(result.text).toContain(`Origin workspace: ${f.root}`)
  expect(result.text).toContain(
    `Additional source path (context budget): later.ts (origin workspace: ${canonical})`,
  )
  expect(result.text).toContain(
    `Unavailable source: denied.ts (origin workspace: ${canonical}; permission not granted)`,
  )
  expect(await taskSourcePacket(undefined, detail, context)).toEqual({ text: "" })
})

test("optional source errors remain notices while cancellation propagates", async () => {
  const f = await fixture()
  const attempt = await f.taskAndAttempt()
  const detail = await getTaskDetail(f.repository, { taskID: attempt.task_id })
  if (detail.status !== "found") throw new Error("missing fixture task")
  const controller = new AbortController()
  const context = {
    sessionID: attempt.session_id,
    agent: "lazers-implementor",
    signal: controller.signal,
  }
  const index = {
    taskContext: async () => {
      throw new Error("source unavailable")
    },
  }
  expect((await taskSourcePacket(index, detail, context)).text).toContain(
    "Source context is unavailable",
  )
  controller.abort(new Error("cancelled source read"))
  await expect(taskSourcePacket(index, detail, context)).rejects.toThrow("cancelled source read")
})

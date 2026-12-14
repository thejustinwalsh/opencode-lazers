import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TaskRepository } from "../storage.ts"
import { QuestionAttention, questionReminderDelayMs } from "./question-attention.ts"

test("a pending native question sends one phone reminder after an hour across restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "lazers-question-attention-"))
  let repo = new TaskRepository(join(root, "tasks.sqlite"), root)
  const pushed: string[] = []
  const cleared: string[] = []
  const pending = new Set(["keep"])
  const native = {
    pending: async (_session: string, id: string) => pending.has(id),
    send: async (_session: string, id: string) => {
      pushed.push(id)
    },
    clear: async (id: string) => {
      cleared.push(id)
    },
  }
  const form = (id: string) => ({
    type: "form.created",
    created: 1000,
    data: { form: { id, sessionID: "owner", metadata: { kind: "question" } } },
  })
  const afterHour = 1000 + questionReminderDelayMs
  try {
    let attention = new QuestionAttention(repo, native)
    attention.observe(form("keep"))
    attention.observe(form("answered"))
    attention.observe(form("gone"))
    attention.observe({ type: "form.replied", data: { id: "answered", sessionID: "owner" } })
    await attention.tick(afterHour - 1)
    expect(pushed).toEqual([])
    repo.close()
    repo = new TaskRepository(join(root, "tasks.sqlite"), root)
    attention = new QuestionAttention(repo, native)
    attention.observe(form("keep"))
    await attention.tick(afterHour)
    await attention.tick(afterHour + questionReminderDelayMs)
    expect(pushed).toEqual(["lazers-question-reminder:keep"])
    attention.observe({ type: "form.cancelled", data: { id: "keep", sessionID: "owner" } })
    expect(cleared).toContain("lazers-question-reminder:keep")
  } finally {
    repo.close()
    rmSync(root, { recursive: true, force: true })
  }
})

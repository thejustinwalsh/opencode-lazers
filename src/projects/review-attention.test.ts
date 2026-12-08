import { expect, test } from "bun:test"
import { notifyReviewAttention, reviewAttentionNotice } from "./review-attention.tsx"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { TaskRepository } from "../storage.ts"
import { CodeReviewIntegrationTargetStore } from "../code-review/integrations/target-store.ts"
import { installPrDelivery } from "../runner/pr-delivery/store.ts"
import { registerProject } from "../project-key.ts"
import { projectsOperations } from "./rpc.ts"

const action = {
  id: "action-1",
  projectDirectory: "/project",
  targetID: "target-1",
  taskID: "task-1",
  pullRequestNumber: 42,
  pullRequestURL: "https://github.com/example/project/pull/42",
  kind: "mergeReady" as const,
  brief: "All configured checks and approvals are complete.",
}

test("review readiness raises visible attention without a resume instruction", () => {
  const notice = reviewAttentionNotice(action)
  expect(notice.title).toBe("PR #42 ready to merge")
  expect(notice.description).toContain("All configured checks and approvals are complete.")
  expect(notice.description).not.toContain("resume")
})

test("review readiness uses GUI attention without invoking a session turn", async () => {
  const toasts: unknown[] = []
  const notifications: unknown[] = []
  await notifyReviewAttention(
    {
      toast: { show: (value: unknown) => toasts.push(value) } as never,
      attention: {
        notify: async (value: unknown) => {
          notifications.push(value)
          return { notification: true, sound: true }
        },
      } as never,
    },
    action,
    { server: "sidecar", sessionID: "session-1" },
  )
  expect(toasts).toHaveLength(1)
  expect(notifications).toEqual([
    {
      id: "lazers-review-attention:action-1",
      title: "PR #42 ready to merge",
      message:
        "All configured checks and approvals are complete. Open the task to inspect the current GitHub state.",
      variant: "default",
      session: { server: "sidecar", id: "session-1" },
    },
  ])
})

test("a confirmed automatic merge notice names the PR without requesting another merge", () => {
  const notice = reviewAttentionNotice({
    ...action,
    id: "completed-action",
    kind: "autoMergeCompleted",
    brief: "GitHub confirmed the automatic merge of PR #42.",
  })
  expect(notice.title).toBe("PR #42 merged automatically")
  expect(notice.description).toContain("GitHub confirmed the automatic merge of PR #42.")
  expect(notice.description).not.toContain("ready to merge")
  expect(notice.description).not.toContain("merge this PR")
})

test("Projects replays persisted automatic merge completion after reopening its database", async () => {
  const root = mkdtempSync(join(tmpdir(), "lazers-merge-attention-"))
  const database = join(root, "tasks.sqlite")
  let repository = new TaskRepository(database, root)
  const targetID = "target-1"
  const completion = {
    id: "auto-merge-completed:action-1",
    projectDirectory: root,
    targetID,
    taskID: "task-1",
    pullRequestNumber: 42,
    pullRequestURL: "https://github.com/example/project/pull/42",
    kind: "autoMergeCompleted",
    brief: "GitHub confirmed the automatic merge of PR #42.",
  }
  let cursor = 0
  const completions = Array.from({ length: 205 }, (_, index) => ({
    ...completion,
    id: `auto-merge-completed:${index + 1}`,
    pullRequestNumber: 42 + index,
    pullRequestURL: `https://github.com/example/project/pull/${42 + index}`,
    brief: `GitHub confirmed the automatic merge of PR #${42 + index}.`,
  }))
  const operations = () =>
    projectsOperations(repository, {
      loaded: () => [root],
      sessionOf: async (id) => ({ id, agent: "architect", archived: false }),
    })
  try {
    await registerProject(repository, { directory: root, opencodeProjectID: "project" })
    new CodeReviewIntegrationTargetStore(repository)
    installPrDelivery(repository)
    repository.atomic((db) => {
      db.query(
        `INSERT INTO runner_pr_auto_merge_submissions(
           project_directory,target_id,action_id,task_id,repository,pull_request_number,head,
           submitted_at,confirmed_at,merged_at,merge_commit,attention_json
         ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        root,
        targetID,
        "action-1",
        "task-1",
        "github.com/example/project",
        42,
        "a".repeat(40),
        1,
        2,
        "2026-12-08T15:00:00Z",
        "b".repeat(40),
        JSON.stringify(completion),
      )
      const insertCompletion = db.query(
        `INSERT INTO runner_pr_auto_merge_completions(
           project_directory,action_id,action_json,created_at
         ) VALUES(?,?,?,?)`,
      )
      for (const [index, action] of completions.entries())
        insertCompletion.run(root, action.id, JSON.stringify(action), index + 1)
    })
    const first = await operations().reviewAttention("session-1", cursor)
    expect(first).toMatchObject({
      ok: true,
      actions: [],
      autoMergeCompletions: {
        items: completions.slice(0, 100).map((action, index) => ({
          sequence: index + 1,
          action,
        })),
        nextCursor: 100,
      },
    })
    if (!first.ok) throw new Error("completion page unavailable")
    cursor = first.autoMergeCompletions.nextCursor!
    repository.close()
    repository = new TaskRepository(database, root)
    new CodeReviewIntegrationTargetStore(repository)
    installPrDelivery(repository)
    const second = await operations().reviewAttention("session-1", cursor)
    expect(second).toMatchObject({
      ok: true,
      autoMergeCompletions: {
        items: completions.slice(100, 200).map((action, index) => ({
          sequence: index + 101,
          action,
        })),
        nextCursor: 200,
      },
    })
    if (!second.ok) throw new Error("completion page unavailable")
    cursor = second.autoMergeCompletions.nextCursor!
    const third = await operations().reviewAttention("session-1", cursor)
    expect(third).toMatchObject({
      ok: true,
      autoMergeCompletions: {
        items: completions.slice(200).map((action, index) => ({
          sequence: index + 201,
          action,
        })),
        nextCursor: 205,
      },
    })
    if (!third.ok) throw new Error("completion page unavailable")
    expect(
      await operations().reviewAttention("session-1", third.autoMergeCompletions.nextCursor!),
    ).toMatchObject({
      ok: true,
      autoMergeCompletions: { items: [], nextCursor: null },
    })
  } finally {
    repository.close()
    rmSync(root, { recursive: true, force: true })
  }
})

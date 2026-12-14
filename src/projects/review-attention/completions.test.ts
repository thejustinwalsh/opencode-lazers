import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { TaskRepository } from "../../storage.ts"
import {
  installPrDelivery,
  PrDeliveryStore,
  type PrDeliveryObservation,
} from "../../runner/pr-delivery/store.ts"
import {
  acceptAutoMergeSubmission,
  recordAutoMergeAttempt,
  type AutoMergeSubmission,
} from "../../runner/pr-delivery/auto-merge-attention.ts"
import { Projects } from "../contract.ts"
import { projectsOperations } from "../rpc.ts"
import { notifyReviewAttention, reviewAttentionNotice } from "../review-attention.tsx"
import type { ReviewAttentionCandidate } from "./candidates.ts"
import {
  completionCursorKey,
  prepareCompletions,
  queryReviewAttention,
  type AutoMergeCompletionPage,
  type CompletionAction,
  type CompletionCursorRow,
  type CompletionCursorStore,
} from "./completions.ts"
import { createReviewAttentionPoller, type ReviewAttentionTimerDriver } from "./poller.ts"

const repositoryName = "github.com/acme/project"
const pullRequestURL = "https://github.com/acme/project/pull/8"
const projectDirectory = "/project"
const actionID = "ledger-action"

type Ledger = {
  repository: TaskRepository
  delivery: PrDeliveryStore
  submission: AutoMergeSubmission
  targetID: string
  taskID: string
  head: string
  base: string
  cleanup(): void
}

/**
 * A real task database with the parent's auto-merge ledger installed, mirroring the delivery
 * fixture in `src/runner/pr-delivery/auto-merge-attention.test.ts`. The completion row is written
 * by the production confirm-on-observation path, so these tests consume the exact payload shape.
 */
function ledgerFixture(): Ledger {
  const root = mkdtempSync(join(tmpdir(), "lazers-completions-"))
  const repository = new TaskRepository(join(root, "tasks.sqlite"), projectDirectory)
  const targetID = crypto.randomUUID()
  const taskID = crypto.randomUUID()
  const head = "d".repeat(40)
  const base = "e".repeat(40)
  const registered = "2026-01-01T00:00:00.000Z"
  repository.atomic((db) => {
    db.query("INSERT INTO lazers_projects(key,created_at,code,name) VALUES(?,?,?,?)").run(
      `path:${projectDirectory}`,
      registered,
      "PRJ1",
      "project",
    )
    db.query("INSERT INTO lazers_project_paths(path,key,last_seen_at) VALUES(?,?,?)").run(
      projectDirectory,
      `path:${projectDirectory}`,
      registered,
    )
  })
  installPrDelivery(repository)
  repository.atomic((db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS code_review_integration_targets(
        project_directory TEXT NOT NULL,target_id TEXT NOT NULL,project_id TEXT NOT NULL,
        branch TEXT NOT NULL,base_branch TEXT NOT NULL,base_revision TEXT NOT NULL,
        remote_name TEXT,repository TEXT,landing_task_id TEXT,merge_policy TEXT,stack_policy TEXT,
        review_policy_json TEXT,pull_request_json TEXT,observed_head TEXT NOT NULL,
        created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
        PRIMARY KEY(project_directory,target_id));
      CREATE TABLE IF NOT EXISTS code_review_integration_target_tasks(
        project_directory TEXT,target_id TEXT,task_id TEXT,ordinal INTEGER
      );`)
    db.query(
      `INSERT INTO code_review_integration_targets(
         project_directory,target_id,project_id,branch,base_branch,base_revision,remote_name,
         repository,landing_task_id,merge_policy,stack_policy,review_policy_json,pull_request_json,
         observed_head,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      projectDirectory,
      targetID,
      "project",
      "feat/standalone",
      "main",
      base,
      "github",
      repositoryName,
      taskID,
      "auto",
      "independent",
      null,
      JSON.stringify({ id: "PR_8", number: 8, url: pullRequestURL, title: null }),
      head,
      1,
      1,
    )
    db.query("INSERT INTO code_review_integration_target_tasks VALUES(?,?,?,?)").run(
      projectDirectory,
      targetID,
      taskID,
      0,
    )
    db.query(
      "INSERT INTO runner_pr_review_watches(project_directory,target_id,snapshot) VALUES(?,?,?)",
    ).run(
      projectDirectory,
      targetID,
      JSON.stringify({
        state: "mergeReady",
        head,
        base: "main",
        baseRevision: base,
        observedAt: 1,
        openedAt: 1,
        brief: "ready",
        actionID,
        actionKey: JSON.stringify([head, base, "mergeReady", null]),
        acknowledged: {},
        items: {},
        reviewers: [],
      }),
    )
  })
  const delivery = new PrDeliveryStore(repository)
  delivery.bind({
    projectDirectory,
    taskID,
    targetID,
    remote: "github",
    repository: repositoryName,
    pullRequestID: "PR_8",
    pullRequestNumber: 8,
    pullRequestURL,
    branch: "feat/standalone",
    baseBranch: "main",
    baseRevision: base,
    reviewedHead: head,
  })
  const submission: AutoMergeSubmission = {
    actionID,
    taskID,
    targetID,
    repository: repositoryName,
    pullRequestNumber: 8,
    head,
  }
  return {
    repository,
    delivery,
    submission,
    targetID,
    taskID,
    head,
    base,
    cleanup: () => {
      repository.close()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

function mergedObservation(f: Ledger): PrDeliveryObservation {
  const mergeCommit = "f".repeat(40)
  return {
    repository: repositoryName,
    pullRequestNumber: 8,
    pullRequestURL,
    branch: "feat/standalone",
    head: f.head,
    base: "main",
    baseRevision: f.base,
    state: "MERGED",
    draft: false,
    mergedAt: "2026-12-08T15:00:00Z",
    mergeCommit,
    containment: {
      status: "checked",
      contained: true,
      compareStatus: "ahead",
      aheadBy: 1,
      behindBy: 0,
      mergeCommit,
      defaultBranch: "main",
      destinationBranch: "main",
    },
    authoritative: true,
    stackStatus: "standalone",
  }
}

/** Records a proven immediate mutation, then observes GitHub's merged state. */
function confirmLazersMerge(f: Ledger): void {
  expect(recordAutoMergeAttempt(f.repository, f.submission)).toBe(true)
  expect(acceptAutoMergeSubmission(f.repository, f.submission, "merge")).toBe(true)
  expect(f.delivery.observe(projectDirectory, f.targetID, mergedObservation(f)).state).toBe(
    "merged",
  )
}

function completionRows(f: Ledger): number {
  return f.repository.read(
    (db) =>
      db
        .query<{ count: number }, [string]>(
          "SELECT count(*) AS count FROM runner_pr_auto_merge_completions WHERE project_directory=?",
        )
        .get(projectDirectory)!.count,
  )
}

type Harness = {
  candidate: ReviewAttentionCandidate
  notified: CompletionAction[]
  createPoller(timers: ReviewAttentionTimerDriver): ReturnType<typeof createReviewAttentionPoller>
  cursors(): CompletionCursorRow[]
  raised(): string[]
}

/**
 * Drives the real `queryReviewAttention` against the real `projectsOperations.reviewAttention`,
 * with durable seen IDs and completion cursors held in plain arrays that survive a "restart"
 * (a fresh poller over the same arrays), exactly like the plugin's storage store.
 */
function harness(f: Ledger): Harness {
  let raised: string[] = []
  let cursorRows: CompletionCursorRow[] = []
  const store: CompletionCursorStore = {
    read: (key) => cursorRows.find((row) => row.key === key)?.sequence ?? 0,
    write: (key, sequence) => {
      const current = cursorRows.find((row) => row.key === key)
      if (current && current.sequence >= sequence) return
      cursorRows = [...cursorRows.filter((row) => row.key !== key), { key, sequence }]
    },
  }
  const operations = projectsOperations(f.repository, {
    sessionOf: async (id) => ({ id, agent: "architect", archived: false }),
    loaded: () => [projectDirectory],
  })
  const candidate: ReviewAttentionCandidate = {
    server: "local",
    project: projectDirectory,
    sessionID: "session-1",
    location: { directory: projectDirectory },
  }
  const notified: CompletionAction[] = []
  return {
    candidate,
    notified,
    createPoller: (timers) =>
      createReviewAttentionPoller({
        signal: new AbortController().signal,
        timers,
        readSeen: () => raised,
        rememberSeen: (ids) => {
          raised = [...ids]
        },
        query: (cand) =>
          queryReviewAttention({
            candidate: cand,
            fetchReviewAttention: (input) =>
              operations.reviewAttention(input.sessionID, input.completionCursor),
            store,
            isSeen: (id) => raised.includes(id),
          }),
        notify: async (action) => {
          notified.push(action as CompletionAction)
        },
      }),
    cursors: () => cursorRows,
    raised: () => raised,
  }
}

function fakeTimers() {
  type Entry = { callback: () => void; cancelled: boolean; fired: boolean }
  const entries: Entry[] = []
  const driver: ReviewAttentionTimerDriver = {
    setTimeout(callback) {
      const entry = { callback, cancelled: false, fired: false }
      entries.push(entry)
      return entry
    },
    clearTimeout(handle) {
      ;(handle as Entry).cancelled = true
    },
  }
  return {
    driver,
    async fireNext() {
      const entry = entries.find((candidate) => !candidate.cancelled && !candidate.fired)
      if (!entry) return
      entry.fired = true
      entry.callback()
      await settle()
    },
  }
}

async function settle() {
  for (let index = 0; index < 128; index++) await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function completionsNotified(h: Harness): CompletionAction[] {
  return h.notified.filter((action) => action.kind === "autoMergeCompleted")
}

// --- prepareCompletions cursor rule -----------------------------------------------------------

function completionAction(id: string): CompletionAction {
  return {
    id,
    projectDirectory,
    targetID: "target-1",
    taskID: "task-1",
    pullRequestNumber: 8,
    pullRequestURL,
    kind: "autoMergeCompleted",
    brief: `GitHub confirmed the automatic merge of PR #8.`,
  }
}

test("prepareCompletions advances the cursor only across the delivered prefix", () => {
  const page = (items: Array<{ sequence: number; id: string }>): AutoMergeCompletionPage => ({
    items: items.map((item) => ({ sequence: item.sequence, action: completionAction(item.id) })),
    nextCursor: items.at(-1)?.sequence ?? null,
  })
  // Nothing seen: the cursor stays put and every completion is returned for delivery.
  expect(
    prepareCompletions(
      page([
        { sequence: 1, id: "a" },
        { sequence: 2, id: "b" },
      ]),
      0,
      () => false,
    ),
  ).toEqual({
    cursor: 0,
    actions: [completionAction("a"), completionAction("b")],
  })
  // A delivered prefix advances the cursor; the first undelivered completion stops it.
  const seen = new Set(["a"])
  const mixed = prepareCompletions(
    page([
      { sequence: 1, id: "a" },
      { sequence: 2, id: "b" },
    ]),
    0,
    (id) => seen.has(id),
  )
  expect(mixed.cursor).toBe(1)
  expect(mixed.actions.map((action) => action.id)).toEqual(["b"])
  // An undelivered first completion never lets the cursor pass it, even after a seen later one.
  const blocked = prepareCompletions(
    page([
      { sequence: 1, id: "a" },
      { sequence: 2, id: "b" },
    ]),
    0,
    (id) => id === "b",
  )
  expect(blocked.cursor).toBe(0)
  expect(blocked.actions.map((action) => action.id)).toEqual(["a"])
  // An all-seen page advances the cursor to the page's next cursor.
  const allSeen = prepareCompletions(page([{ sequence: 3, id: "a" }]), 2, () => true)
  expect(allSeen.cursor).toBe(3)
  expect(allSeen.actions).toEqual([])
  // An all-seen page whose raw window ended in malformed rows skips past them.
  const trailingMalformed = prepareCompletions(
    { items: [{ sequence: 1, action: completionAction("a") }], nextCursor: 3 },
    0,
    () => true,
  )
  expect(trailingMalformed.cursor).toBe(3)
  expect(trailingMalformed.actions).toEqual([])
  // A window of only malformed rows never blocks the cursor.
  const onlyMalformed = prepareCompletions({ items: [], nextCursor: 5 }, 0, () => false)
  expect(onlyMalformed.cursor).toBe(5)
  expect(onlyMalformed.actions).toEqual([])
})

// --- the completion notice --------------------------------------------------------------------

test("a completion notice references the PR and describes the completed merge", () => {
  const action = completionAction("auto-merge-completed:ledger-action:target-1:head")
  const notice = reviewAttentionNotice(action)
  expect(notice.title).toBe("PR #8 merged automatically")
  expect(notice.description).toContain("GitHub confirmed the automatic merge of PR #8.")
  expect(notice.description).toContain("completed merge")
})

test("a completion is delivered through the persistent toast and attention surfaces", async () => {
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
    completionAction("auto-merge-completed:ledger-action:target-1:head"),
    { server: "sidecar", sessionID: "session-1" },
  )
  expect(toasts).toHaveLength(1)
  expect(notifications).toEqual([
    {
      id: "lazers-review-attention:auto-merge-completed:ledger-action:target-1:head",
      title: "PR #8 merged automatically",
      message:
        "GitHub confirmed the automatic merge of PR #8. Open the task to inspect the completed merge.",
      variant: "default",
      session: { server: "sidecar", id: "session-1" },
    },
  ])
})

// --- the acceptance flows, end to end over the real ledger ------------------------------------

test("one-confirmation-per-merge: a confirmed LAZERS merge confirms exactly once across repeated polls", async () => {
  const f = ledgerFixture()
  try {
    confirmLazersMerge(f)
    expect(completionRows(f)).toBe(1)
    const h = harness(f)
    const timers = fakeTimers()
    const poller = h.createPoller(timers.driver)
    poller.observe([h.candidate])
    await settle()
    expect(completionsNotified(h)).toHaveLength(1)
    // The confirmation is tied to the owning task and references the PR.
    expect(completionsNotified(h)[0]).toMatchObject({
      taskID: f.taskID,
      pullRequestNumber: 8,
      pullRequestURL,
      kind: "autoMergeCompleted",
    })
    // Repeated polls never raise a second confirmation for the same merge.
    await timers.fireNext()
    await timers.fireNext()
    expect(completionsNotified(h)).toHaveLength(1)
    poller.stop()
  } finally {
    f.cleanup()
  }
})

test("no-false-attribution: a merge with no LAZERS submission records no completion and confirms nothing", async () => {
  const f = ledgerFixture()
  try {
    // Observe the merge without ever recording a LAZERS submission.
    expect(f.delivery.observe(projectDirectory, f.targetID, mergedObservation(f)).state).toBe(
      "merged",
    )
    expect(completionRows(f)).toBe(0)
    const h = harness(f)
    const poller = h.createPoller(fakeTimers().driver)
    poller.observe([h.candidate])
    await settle()
    expect(completionsNotified(h)).toHaveLength(0)
    poller.stop()
  } finally {
    f.cleanup()
  }
})

test("review attention skips a full page of corrupt live actions and advances the completion cursor", async () => {
  const f = ledgerFixture()
  try {
    confirmLazersMerge(f)
    const ordinary = {
      ...completionAction("review-ready"),
      targetID: f.targetID,
      taskID: f.taskID,
      kind: "humanReviewReady" as const,
      brief: "Ready for human review.",
    }
    const completion = completionAction("corrupt-completion")
    const lastSequence = f.repository.atomic((db) => {
      const insertAction = db.query(
        `INSERT INTO runner_pr_review_actions(id,project_directory,target_id,action_json)
         VALUES(?,?,?,?)`,
      )
      // These rows pass the SQL eligibility rules but must not fill the live-action page.
      for (let i = 0; i < 100; i++) {
        const id = `invalid-url-${i}`
        const targetID = `other-target-${i}`
        insertAction.run(
          id,
          projectDirectory,
          targetID,
          JSON.stringify({ ...ordinary, id, targetID, pullRequestURL: "not a URL" }),
        )
      }
      insertAction.run(
        ordinary.id,
        projectDirectory,
        ordinary.targetID,
        JSON.stringify({ ...ordinary, head: f.head }),
      )
      insertAction.run("corrupt-action", projectDirectory, "corrupt-target", "{not json")
      const insertCompletion = db.query<{ sequence: number }, [string, string, string, number]>(
        `INSERT INTO runner_pr_auto_merge_completions(
           project_directory,action_id,action_json,created_at)
         VALUES(?,?,?,?) RETURNING sequence`,
      )
      insertCompletion.get(
        projectDirectory,
        "invalid-number",
        JSON.stringify({ ...completion, pullRequestNumber: 0 }),
        2,
      )
      insertCompletion.get(
        projectDirectory,
        "empty-brief",
        JSON.stringify({ ...completion, brief: "" }),
        3,
      )
      insertCompletion.get(projectDirectory, "invalid-json", "{not json", 4)
      return insertCompletion.get(projectDirectory, "null-json", "null", 5)!.sequence
    })
    const operations = projectsOperations(f.repository, {
      sessionOf: async (id) => ({ id, agent: "architect", archived: false }),
      loaded: () => [projectDirectory],
    })
    const output = Projects.methods.reviewAttention.output
    const view = output.parse(await operations.reviewAttention("session-1", 0))
    expect(view.ok).toBe(true)
    if (!view.ok) return
    expect(view.actions).toEqual([ordinary])
    expect(view.autoMergeCompletions.items.map((item) => item.action)).toEqual([
      {
        ...completionAction(`auto-merge-completed:${actionID}:${f.targetID}:${f.head}`),
        targetID: f.targetID,
        taskID: f.taskID,
      },
    ])
    expect(view.autoMergeCompletions.nextCursor).toBe(lastSequence)
    expect(output.parse(await operations.reviewAttention("session-1", lastSequence))).toEqual({
      ok: true,
      actions: [ordinary],
      autoMergeCompletions: { items: [], nextCursor: null },
    })
  } finally {
    f.cleanup()
  }
})

test("a corrupt auto-merge watch cannot block review attention", async () => {
  const f = ledgerFixture()
  try {
    const mergeReady = {
      ...completionAction("merge-ready"),
      targetID: f.targetID,
      taskID: f.taskID,
      kind: "mergeReady" as const,
      brief: "Ready to merge.",
    }
    const setWatch = (snapshot: string) =>
      f.repository.atomic((db) =>
        db
          .query(
            "UPDATE runner_pr_review_watches SET snapshot=? WHERE project_directory=? AND target_id=?",
          )
          .run(snapshot, projectDirectory, f.targetID),
      )
    f.repository.atomic((db) =>
      db
        .query(
          `INSERT INTO runner_pr_review_actions(id,project_directory,target_id,action_json)
           VALUES(?,?,?,?)`,
        )
        .run(mergeReady.id, projectDirectory, f.targetID, JSON.stringify(mergeReady)),
    )
    const operations = projectsOperations(f.repository, {
      sessionOf: async (id) => ({ id, agent: "architect", archived: false }),
      loaded: () => [projectDirectory],
    })
    const read = async () =>
      Projects.methods.reviewAttention.output.parse(
        await operations.reviewAttention("session-1", 0),
      )
    setWatch('{"autoMergeAllowed":true}')
    expect(await read()).toMatchObject({ ok: true, actions: [] })
    setWatch("{not json")
    expect(await read()).toMatchObject({ ok: true, actions: [mergeReady] })
  } finally {
    f.cleanup()
  }
})

test("restart-durability: a restart between submission and observation still confirms exactly once", async () => {
  const f = ledgerFixture()
  try {
    // The runtime submitted and observed the merge; the completion is durable in the database.
    confirmLazersMerge(f)
    expect(completionRows(f)).toBe(1)
    const h = harness(f)
    // The GUI restarts before it ever observed the completion: durable state is empty.
    const afterRestart = h.createPoller(fakeTimers().driver)
    afterRestart.observe([h.candidate])
    await settle()
    expect(completionsNotified(h)).toHaveLength(1)
    afterRestart.stop()
    // A second restart must not re-deliver the confirmation.
    const secondRestart = h.createPoller(fakeTimers().driver)
    secondRestart.observe([h.candidate])
    await settle()
    expect(completionsNotified(h)).toHaveLength(1)
    secondRestart.stop()
    // The durable cursor advanced past the delivered completion.
    expect(h.cursors()[0]?.key).toBe(completionCursorKey(h.candidate))
    expect(h.cursors()[0]?.sequence).toBeGreaterThan(0)
  } finally {
    f.cleanup()
  }
})

test("a durable completion cursor is reused across restarts and never re-confirms a delivered merge", async () => {
  const f = ledgerFixture()
  try {
    confirmLazersMerge(f)
    const h = harness(f)
    // First session delivers the completion.
    const first = h.createPoller(fakeTimers().driver)
    first.observe([h.candidate])
    await settle()
    first.stop()
    expect(completionsNotified(h)).toHaveLength(1)
    const deliveredCursor = h.cursors()[0]?.sequence ?? 0
    // A restart re-polls: the completion is already seen, so the cursor only advances and nothing re-confirms.
    const restarted = h.createPoller(fakeTimers().driver)
    restarted.observe([h.candidate])
    await settle()
    restarted.stop()
    expect(completionsNotified(h)).toHaveLength(1)
    expect(h.cursors()[0]?.sequence).toBeGreaterThanOrEqual(deliveredCursor)
  } finally {
    f.cleanup()
  }
})
